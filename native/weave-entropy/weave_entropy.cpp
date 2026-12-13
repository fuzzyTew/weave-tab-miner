// native/weave-entropy/weave_entropy.cpp — replica 2.9 packing entropies, served over a pipe to
// the Node miner (apps/node/native-entropy.mjs).
//
//   weave-entropy [--threads N] [--light] [--cache-entries N]
//
// Requests on stdin, each: request id (4 bytes, little-endian), key length (1 byte), key,
// slice count (4 bytes), slice length (4 bytes), then that many slice starts (4 bytes each).
// With a slice count of 0 the answer is the whole entropy (8 MiB); else the slices, one
// after another: what packing a batch needs of an entropy is its 8 KiB slice for each chunk,
// so the pipe carries a fraction of the entropy (a fill passing whole entropies spent most
// of its packing time moving 30 GB through the pipe, Dec 8). Entropies are kept in an LRU of
// `--cache-entries` (default 64), and one asked for while it is being made is waited for,
// not made twice.
// Answers on stdout, each: request id (4 bytes), length (4 bytes; 0 for a failure), the
// bytes. Answers come in the order they finish, not the order asked.
// Progress and errors go to stderr as text; "ready" once it takes requests.
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <future>
#include <list>
#include <map>
#include <memory>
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
    uint32_t sliceLength = 0;
    std::vector<uint32_t> sliceStarts; // empty: the whole entropy
  };

  using Entropy = std::shared_ptr<const std::vector<unsigned char>>;

  EntropyServer(unsigned int threads, bool fullMemory, size_t cacheEntries) : threads(threads), cacheEntries(cacheEntries), randomx(fullMemory, threads) {}

  void run() {
    std::vector<std::thread> workers;
    for (unsigned int index = 0; index < threads; index++) workers.emplace_back([this] { work(); });
    std::fprintf(stderr, "ready: %u thread(s), %s, keeping %zu entropies\n", threads, randomx.fullMemory ? "full memory (shared 2 GiB dataset)" : "light (shared 512 MiB cache)", cacheEntries);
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
      uint32_t sliceCount = 0;
      if (std::fread(&sliceCount, 4, 1, stdin) != 1 || std::fread(&request.sliceLength, 4, 1, stdin) != 1) break;
      request.sliceStarts.resize(sliceCount);
      if (sliceCount && std::fread(request.sliceStarts.data(), 4, sliceCount, stdin) != sliceCount) break;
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
    for (;;) {
      Request request;
      {
        std::unique_lock<std::mutex> lock(queueMutex);
        queueReady.wait(lock, [this] { return !queue.empty() || inputClosed; });
        if (queue.empty()) return;
        request = std::move(queue.front());
        queue.pop_front();
      }
      const Entropy entropy = entropyFor(worker, request.key);
      // One line a request, for the host to count (it keeps these lines out of its log): what
      // RandomX actually computed, beside what its cache served and what waited on another thread.
      std::fprintf(stderr, "counts: made %lu reused %lu joined %lu making_ms %lu\n", madeCount.load(), reusedCount.load(), joinedCount.load(), makingMicroseconds.load() / 1000);
      if (!entropy) {
        answer(request.id, nullptr, 0);
        continue;
      }
      if (request.sliceStarts.empty()) {
        answer(request.id, entropy->data(), entropy->size());
        continue;
      }
      std::vector<unsigned char> slices(request.sliceStarts.size() * static_cast<size_t>(request.sliceLength));
      bool inside = true;
      for (size_t index = 0; index < request.sliceStarts.size(); index++) {
        const size_t start = request.sliceStarts[index];
        if (start + request.sliceLength > entropy->size()) { inside = false; break; }
        std::memcpy(slices.data() + index * request.sliceLength, entropy->data() + start, request.sliceLength);
      }
      if (inside) answer(request.id, slices.data(), slices.size());
      else answer(request.id, nullptr, 0);
    }
  }

  // The entropy for `key`: from the cache, from another thread already making it, or made here.
  Entropy entropyFor(EntropyWorker& worker, const std::vector<unsigned char>& key) {
    const std::string name(key.begin(), key.end());
    std::promise<Entropy> making;
    std::shared_future<Entropy> pending;
    {
      std::lock_guard<std::mutex> lock(cacheMutex);
      auto found = cache.find(name);
      if (found != cache.end()) {
        recentlyUsed.splice(recentlyUsed.end(), recentlyUsed, found->second.second);
        reusedCount++;
        return found->second.first;
      }
      auto inProgress = makingNow.find(name);
      if (inProgress != makingNow.end()) pending = inProgress->second;
      else makingNow.emplace(name, making.get_future().share());
    }
    if (pending.valid()) {
      joinedCount++;
      return pending.get();
    }

    auto made = std::make_shared<std::vector<unsigned char>>();
    const auto makingStarted = std::chrono::steady_clock::now();
    const Entropy entropy = worker.entropyFor(key, *made) ? Entropy(made) : nullptr;
    makingMicroseconds += std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now() - makingStarted).count();
    {
      std::lock_guard<std::mutex> lock(cacheMutex);
      makingNow.erase(name);
      if (entropy && cacheEntries) {
        recentlyUsed.push_back(name);
        cache.emplace(name, std::make_pair(entropy, std::prev(recentlyUsed.end())));
        while (cache.size() > cacheEntries) {
          cache.erase(recentlyUsed.front());
          recentlyUsed.pop_front();
        }
      }
    }
    madeCount++;
    making.set_value(entropy);
    return entropy;
  }

  void answer(uint32_t id, const unsigned char* bytes, size_t size) {
    std::lock_guard<std::mutex> lock(outputMutex);
    const uint32_t length = static_cast<uint32_t>(size);
    std::fwrite(&id, 4, 1, stdout);
    std::fwrite(&length, 4, 1, stdout);
    if (length) std::fwrite(bytes, 1, length, stdout);
    std::fflush(stdout);
  }

  const unsigned int threads;
  const size_t cacheEntries;
  std::mutex cacheMutex;
  std::atomic<unsigned long> madeCount{0}, reusedCount{0}, joinedCount{0}, makingMicroseconds{0}; // makingMicroseconds: thread time in RandomX, summed over threads; // entropies computed, served from the cache, and waited for while another thread made them
  std::list<std::string> recentlyUsed; // least recently used first
  std::map<std::string, std::pair<Entropy, std::list<std::string>::iterator>> cache;
  std::map<std::string, std::shared_future<Entropy>> makingNow;
  SharedRandomx randomx;
  std::mutex queueMutex;
  std::condition_variable queueReady;
  std::deque<Request> queue;
  bool inputClosed = false;
  std::mutex outputMutex;
};

class WeaveEntropyCommand {
  // The command line: --threads N (default: every hardware thread), --light, --cache-entries N (entropies kept, 8 MiB each).
 public:
  static int main(int argc, char** argv) {
    unsigned int threads = std::thread::hardware_concurrency();
    bool fullMemory = true;
    size_t cacheEntries = 64;
    for (int index = 1; index < argc; index++) {
      const std::string argument = argv[index];
      if (argument == "--threads" && index + 1 < argc) threads = static_cast<unsigned int>(std::strtoul(argv[++index], nullptr, 10));
      else if (argument == "--cache-entries" && index + 1 < argc) cacheEntries = std::strtoul(argv[++index], nullptr, 10);
      else if (argument == "--light") fullMemory = false;
      else {
        std::fprintf(stderr, "usage: weave-entropy [--threads N] [--light] [--cache-entries N]\n");
        return 2;
      }
    }
    if (threads == 0) threads = 1;
    try {
      EntropyServer(threads, fullMemory, cacheEntries).run();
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
