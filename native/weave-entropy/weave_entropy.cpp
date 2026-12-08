// native/weave-entropy/weave_entropy.cpp — replica 2.9 packing entropies, served over a pipe to
// the Node miner (apps/node/native-entropy.mjs).
//
//   weave-entropy [--threads N] [--light]
//
// Requests on stdin, each: request id (4 bytes, little-endian), key length (1 byte), key.
// Answers on stdout, each: request id (4 bytes), entropy length (4 bytes; 0 for a failure),
// the entropy (8 MiB). Answers come in the order entropies finish, not the order asked.
// Progress and errors go to stderr as text; "ready" once it takes requests.
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "randomx.h"
#include "randomx_squared.h"

class EntropyParameters {
  // Arweave's replica 2.9 constants (arweave_lib_constants_consensus.hrl, _base.hrl) and the
  // far mix's block size, which ar_rxsquared_nif.c passes as a literal 6.
 public:
  static constexpr unsigned int SUB_CHUNK_COUNT = 32;
  static constexpr unsigned int SUB_CHUNK_SIZE = 8192;
  static constexpr unsigned int LANE_COUNT = 4;
  static constexpr unsigned int DEPTH = 3;
  static constexpr unsigned int PROGRAM_COUNT = 6;
  static constexpr unsigned int FAR_MIX_BLOCK_SIZE = 6;
  // RANDOMX_PACKING_KEY in ar_consensus.hrl: every packing shares this RandomX cache key.
  static constexpr const char* PACKING_KEY = "default arweave 2.5 pack key";
};

class SharedRandomx {
  // The RandomX state every thread shares: in full-memory mode the 2 GiB dataset (built once,
  // by all threads, from the 512 MiB cache, which is then released), else the cache alone
  // ("light" mode: each program step computes dataset items from the cache, several times
  // slower, for machines without the memory). Flags are what this CPU supports
  // (randomx_get_flags: JIT, hardware AES, the fastest Argon2), with large pages tried first.
 public:
  SharedRandomx(bool fullMemory, unsigned int threads) : fullMemory(fullMemory) {
    flags = randomx_get_flags();
    cache = allocateCache();
    if (!cache) throw std::runtime_error("could not allocate the RandomX cache (512 MiB)");
    randomx_init_cache(cache, EntropyParameters::PACKING_KEY, std::strlen(EntropyParameters::PACKING_KEY));
    if (!fullMemory) return;

    dataset = randomx_alloc_dataset(flags | RANDOMX_FLAG_LARGE_PAGES);
    if (dataset) flags = flags | RANDOMX_FLAG_LARGE_PAGES;
    else dataset = randomx_alloc_dataset(flags);
    if (!dataset) throw std::runtime_error("could not allocate the RandomX dataset (2 GiB); try --light");
    initDataset(threads);
    randomx_release_cache(cache);
    cache = nullptr;
    flags = flags | RANDOMX_FLAG_FULL_MEM;
  }

  ~SharedRandomx() {
    if (dataset) randomx_release_dataset(dataset);
    if (cache) randomx_release_cache(cache);
  }

  randomx_vm* createVm() const {
    return randomx_create_vm(flags, cache, dataset);
  }

  const bool fullMemory;

 private:
  randomx_cache* allocateCache() {
    randomx_cache* allocated = randomx_alloc_cache(flags | RANDOMX_FLAG_LARGE_PAGES);
    if (allocated) flags = flags | RANDOMX_FLAG_LARGE_PAGES;
    else allocated = randomx_alloc_cache(flags);
    return allocated;
  }

  // Splits the dataset's items among `threads` threads, as the RandomX benchmark does.
  void initDataset(unsigned int threads) {
    const unsigned long itemCount = randomx_dataset_item_count();
    std::vector<std::thread> builders;
    for (unsigned int index = 0; index < threads; index++) {
      const unsigned long start = itemCount * index / threads;
      const unsigned long end = itemCount * (index + 1) / threads;
      builders.emplace_back([this, start, end] { randomx_init_dataset(dataset, cache, start, end - start); });
    }
    for (std::thread& builder : builders) builder.join();
  }

  randomx_flags flags;
  randomx_cache* cache = nullptr;
  randomx_dataset* dataset = nullptr;
};

class EntropyWorker {
  // One thread's VMs: rsp_fused_entropy runs two sets of LANE_COUNT VMs, mixing between them.
  // Their scratchpads (2 MiB each) are all a thread holds of its own.
 public:
  explicit EntropyWorker(const SharedRandomx& randomx) : vms(2 * EntropyParameters::LANE_COUNT, nullptr) {
    for (randomx_vm*& vm : vms) {
      vm = randomx.createVm();
      if (!vm) throw std::runtime_error("randomx_create_vm failed");
    }
  }

  ~EntropyWorker() {
    for (randomx_vm* vm : vms) if (vm) randomx_destroy_vm(vm);
  }

  EntropyWorker(const EntropyWorker&) = delete;
  EntropyWorker& operator=(const EntropyWorker&) = delete;

  // The entropy for `key` into `entropy` (resized to LANE_COUNT scratchpads: 8 MiB); false on failure.
  bool entropyFor(const std::vector<unsigned char>& key, std::vector<unsigned char>& entropy) {
    const size_t scratchpadSize = randomx_get_scratchpad_size();
    entropy.resize(scratchpadSize * EntropyParameters::LANE_COUNT);
    return rsp_fused_entropy(vms.data(), scratchpadSize, EntropyParameters::SUB_CHUNK_COUNT, EntropyParameters::SUB_CHUNK_SIZE,
                             EntropyParameters::LANE_COUNT, EntropyParameters::DEPTH, EntropyParameters::PROGRAM_COUNT,
                             EntropyParameters::FAR_MIX_BLOCK_SIZE, key.data(), key.size(), entropy.data()) == 1;
  }

 private:
  std::vector<randomx_vm*> vms;
};

class EntropyServer {
  // Reads requests from stdin on the main thread, queues them, and lets `threads` workers
  // answer on stdout (one writer at a time, each answer whole). Ends when stdin closes and
  // every queued request is answered.
 public:
  struct Request {
    uint32_t id;
    std::vector<unsigned char> key;
  };

  EntropyServer(unsigned int threads, bool fullMemory) : threads(threads), randomx(fullMemory, threads) {}

  void run() {
    std::vector<std::thread> workers;
    for (unsigned int index = 0; index < threads; index++) workers.emplace_back([this] { work(); });
    std::fprintf(stderr, "ready: %u thread(s), %s\n", threads, randomx.fullMemory ? "full memory (shared 2 GiB dataset)" : "light (shared 512 MiB cache)");
    readRequests();
    for (std::thread& worker : workers) worker.join();
  }

 private:
  void readRequests() {
    for (;;) {
      unsigned char header[5];
      if (std::fread(header, 1, sizeof(header), stdin) != sizeof(header)) break;
      Request request;
      std::memcpy(&request.id, header, 4);
      request.key.resize(header[4]);
      if (!request.key.empty() && std::fread(request.key.data(), 1, request.key.size(), stdin) != request.key.size()) break;
      {
        std::lock_guard<std::mutex> lock(queueMutex);
        queue.push_back(std::move(request));
      }
      queueReady.notify_one();
    }
    {
      std::lock_guard<std::mutex> lock(queueMutex);
      inputClosed = true;
    }
    queueReady.notify_all();
  }

  void work() {
    EntropyWorker worker(randomx);
    std::vector<unsigned char> entropy;
    for (;;) {
      Request request;
      {
        std::unique_lock<std::mutex> lock(queueMutex);
        queueReady.wait(lock, [this] { return !queue.empty() || inputClosed; });
        if (queue.empty()) return;
        request = std::move(queue.front());
        queue.pop_front();
      }
      const bool made = worker.entropyFor(request.key, entropy);
      answer(request.id, made ? entropy : std::vector<unsigned char>());
    }
  }

  void answer(uint32_t id, const std::vector<unsigned char>& entropy) {
    std::lock_guard<std::mutex> lock(outputMutex);
    const uint32_t length = static_cast<uint32_t>(entropy.size());
    std::fwrite(&id, 4, 1, stdout);
    std::fwrite(&length, 4, 1, stdout);
    if (length) std::fwrite(entropy.data(), 1, length, stdout);
    std::fflush(stdout);
  }

  const unsigned int threads;
  SharedRandomx randomx;
  std::mutex queueMutex;
  std::condition_variable queueReady;
  std::deque<Request> queue;
  bool inputClosed = false;
  std::mutex outputMutex;
};

class WeaveEntropyCommand {
  // The command line: --threads N (default: every hardware thread) and --light.
 public:
  static int main(int argc, char** argv) {
    unsigned int threads = std::thread::hardware_concurrency();
    bool fullMemory = true;
    for (int index = 1; index < argc; index++) {
      const std::string argument = argv[index];
      if (argument == "--threads" && index + 1 < argc) threads = static_cast<unsigned int>(std::strtoul(argv[++index], nullptr, 10));
      else if (argument == "--light") fullMemory = false;
      else {
        std::fprintf(stderr, "usage: weave-entropy [--threads N] [--light]\n");
        return 2;
      }
    }
    if (threads == 0) threads = 1;
    try {
      EntropyServer(threads, fullMemory).run();
      return 0;
    } catch (const std::exception& error) {
      std::fprintf(stderr, "error: %s\n", error.what());
      return 1;
    }
  }
};

int main(int argc, char** argv) {
  return WeaveEntropyCommand::main(argc, argv);
}
