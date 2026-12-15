# weave-entropy: replica 2.9 packing entropy in native code, for the Node fill machine.
# One RandomX dataset (2 GiB) with JIT shared by every thread, where the WebAssembly packer
# keeps a 512 MiB cache per thread and interprets: so a machine packs on all its cores.
#
# The entropy itself is Arweave's own code (rsp_fused_entropy in randomx_squared.cpp) over
# Arweave's RandomX fork in its "squared" configuration, both fetched at pinned commits when
# this is configured (they are GPL-2.0 and BSD-3 respectively; nothing of theirs is kept in
# this repository), so what it makes is what nodes make.
#
#   cmake -S native/weave-entropy -B native/weave-entropy/build -DCMAKE_BUILD_TYPE=Release
#   cmake --build native/weave-entropy/build -j
cmake_minimum_required(VERSION 3.16)
project(weave_entropy CXX C ASM)
set(CMAKE_CXX_STANDARD 17)

# Arweave's commit carrying rsp_fused_entropy, and the RandomX fork its submodule pins there.
set(ARWEAVE_COMMIT c5fb1c521b10ee6a6bdf93fbd84bf95bdfc6d1a6 CACHE STRING "Arweave commit to take randomx_squared.cpp from")
set(RANDOMX_COMMIT eef4dc86485473457ee42e39d88a78caaf4c9035 CACHE STRING "ArweaveTeam/RandomX commit")

include(FetchContent)
# The "squared" build (apps/arweave/lib/Makefile RANDOMX_CMAKE_OPTIONS_squared): 512 MiB cache,
# 2 GiB dataset, 2 MiB scratchpad at every level.
set(RANDOMX_ARGON_MEMORY 524288 CACHE STRING "" FORCE)
set(RANDOMX_DATASET_BASE_SIZE 2147483648 CACHE STRING "" FORCE)
set(RANDOMX_SCRATCHPAD_L1 2097152 CACHE STRING "" FORCE)
set(RANDOMX_SCRATCHPAD_L2 2097152 CACHE STRING "" FORCE)
set(RANDOMX_SCRATCHPAD_L3 2097152 CACHE STRING "" FORCE)
FetchContent_Declare(randomx GIT_REPOSITORY https://github.com/ArweaveTeam/RandomX.git GIT_TAG ${RANDOMX_COMMIT})
FetchContent_MakeAvailable(randomx)

# Arweave's entropy source files, one by one (the whole repository is large).
set(ARWEAVE_RAW https://raw.githubusercontent.com/ArweaveTeam/arweave/${ARWEAVE_COMMIT}/apps/arweave/c_src/randomx)
foreach(source randomx_squared.cpp randomx_squared.h crc32.h feistel_msgsize_key_cipher.h)
  if(NOT EXISTS ${CMAKE_BINARY_DIR}/arweave/${source})
    file(DOWNLOAD ${ARWEAVE_RAW}/${source} ${CMAKE_BINARY_DIR}/arweave/${source} STATUS download_status)
    list(GET download_status 0 download_code)
    if(NOT download_code EQUAL 0)
      list(GET download_status 1 download_reason)
      message(FATAL_ERROR "could not download ${source} from ${ARWEAVE_RAW}: ${download_reason}")
    endif()
  endif()
endforeach()

find_package(OpenSSL REQUIRED)
find_package(Threads REQUIRED)
add_executable(weave-entropy weave_entropy.cpp ${CMAKE_BINARY_DIR}/arweave/randomx_squared.cpp)
target_include_directories(weave-entropy PRIVATE ${CMAKE_BINARY_DIR}/arweave ${randomx_SOURCE_DIR}/src)
# randomx_squared.cpp reads RandomX's internal headers, which must see the same configuration as the library.
target_compile_definitions(weave-entropy PRIVATE RANDOMX_ARGON_MEMORY=524288 RANDOMX_DATASET_BASE_SIZE=2147483648 RANDOMX_SCRATCHPAD_L1=2097152 RANDOMX_SCRATCHPAD_L2=2097152 RANDOMX_SCRATCHPAD_L3=2097152)
# CRC-32C (SSE 4.2 on x86-64, the CRC extension on ARM) for the near mix.
if(CMAKE_SYSTEM_PROCESSOR MATCHES "x86_64|AMD64")
  target_compile_options(weave-entropy PRIVATE -msse4.2)
elseif(CMAKE_SYSTEM_PROCESSOR MATCHES "aarch64|arm64")
  target_compile_options(weave-entropy PRIVATE -march=armv8-a+crc)
endif()
# OpenSSL's SHA256_* (deprecated in 3.0, still there) is what randomx_squared.cpp calls.
target_compile_options(weave-entropy PRIVATE -Wno-deprecated-declarations)
target_link_libraries(weave-entropy PRIVATE randomx OpenSSL::Crypto Threads::Threads)
# WEAVE_ENTROPY_PORTABLE: the binary GitHub Actions builds once for every fill machine
# (.github/workflows/native-binary.yml) carries its C++ runtime and OpenSSL's libcrypto
# inside, so it needs only the machine's C library (glibc, as in the node:22 image it is
# built in). Configure with -DOPENSSL_USE_STATIC_LIBS=TRUE too, so find_package picks libcrypto.a.
option(WEAVE_ENTROPY_PORTABLE "Link the C++ runtime statically, for a prebuilt binary" OFF)
if(WEAVE_ENTROPY_PORTABLE)
  target_link_options(weave-entropy PRIVATE -static-libstdc++ -static-libgcc)
endif()
