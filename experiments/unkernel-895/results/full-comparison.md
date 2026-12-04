| Case | Phase | n | Docker arm64 (ms) | unkernel (ms) | unkernel ÷ Docker |
| --- | --- | ---: | ---: | ---: | ---: |
| create1k | mount | 2 | 24 | 203 | 8.5× |
| create1k | exec | 2 | 190 | 2,007 | 10.5× |
| create1k | commit | 2 | 61 | 2,924 | 47.9× |
| create1k | unmount | 2 | 12 | 108 | 9.4× |
| create1k | raw_exec | 2 | 18 | 245 | 13.6× |
| create10k | mount | 2 | 14 | 168 | 11.6× |
| create10k | exec | 2 | 2,018 | 22,534 | 11.2× |
| create10k | commit | 2 | 580 | 25,626 | 44.1× |
| create10k | unmount | 2 | 20 | 120 | 5.9× |
| create10k | raw_exec | 2 | 138 | 1,474 | 10.7× |
| read10k | mount | 2 | 16 | 138 | 8.7× |
| read10k | walk | 2 | 544 | 6,131 | 11.3× |
| read10k | read | 2 | 1,262 | 9,175 | 7.3× |
| read10k | unmount | 2 | 20 | 95 | 4.9× |
| read10k | raw_exec | 2 | 121 | 224 | 1.8× |
| edit100m | mount | 2 | 18 | 136 | 7.5× |
| edit100m | seqread | 2 | 419 | 4,714 | 11.3× |
| edit100m | exec | 2 | 10 | 88 | 8.8× |
| edit100m | commit | 2 | 12 | 142 | 12.4× |
| edit100m | unmount | 2 | 13 | 93 | 7.2× |
| write100m | mount | 2 | 16 | 136 | 8.5× |
| write100m | exec | 2 | 268 | 1,378 | 5.1× |
| write100m | commit | 2 | 81 | 644 | 8.0× |
| write100m | unmount | 2 | 18 | 103 | 5.6× |
| write100m | raw_exec | 2 | 36 | 25 | 0.7× |
| gitstatus | mount | 2 | 32 | 140 | 4.4× |
| gitstatus | status1 | 2 | 128 | 1,870 | 14.6× |
| gitstatus | status2 | 2 | 27 | 402 | 14.9× |
| gitstatus | commit | 2 | 9.0 | 174 | 19.3× |
| gitstatus | unmount | 2 | 12 | 120 | 9.6× |
| gitstatus | raw_exec | 2 | 5.0 | 96 | 19.2× |
| calls | file_write | 10 | 8.0 | 170 | 21.2× |
| calls | file_read | 6 | 3.0 | 48 | 15.8× |
| calls | file_grep | 2 | 102 | 1,823 | 18.0× |
| calls | commit_list | 2 | 4.5 | 57 | 12.7× |
| cycles | mount | 20 | 13 | 122 | 9.4× |
| cycles | exec | 20 | 6.0 | 86 | 14.2× |
| cycles | commit | 20 | 7.0 | 124 | 17.7× |
| cycles | unmount | 20 | 11 | 89 | 8.1× |

Ratio over 39 phases: median 10.5×, min 0.7×, max 47.9×

- Docker: HOST docker Docker Desktop 6.12.76-linuxkit image=sha256:86352685867645544e0bb95249e2dad20ba72ac1395fa699c7298cefcfc5015b cpus=4 memMiB=3072; ENV Linux 6.12.76-linuxkit aarch64 cpus=8 mem=8126948kB layerfs=layerfs 2.0.0; STORE_KB 110372; WALL_MS 16781; CONTAINER_MEM 346.7MiB / 3GiB
- unkernel: HOST unkernel 0.3.0-261202-b033dc7 node v24.21.0 cpus=4 memMiB=3072 jit=true script=bench.sh data=/data; BOOT_MS 468; ENV Linux 7.3.4+ aarch64 cpus=4 mem=3050840kB layerfs=layerfs 2.0.0; STORE_KB 110152; WALL_MS 216484; NODE_MAXRSS_KB 1413008
