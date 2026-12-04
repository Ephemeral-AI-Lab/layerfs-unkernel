| Case | Phase | n | Docker arm64 (ms) | unkernel (ms) | unkernel ÷ Docker |
| --- | --- | ---: | ---: | ---: | ---: |
| diag | cpu_shell_loop_200k | 1 | 341 | 13,755 | 40.3× |
| diag | cpu_sha256_32m | 1 | 19 | 196 | 10.3× |
| diag | cpu_gzip_32m | 1 | 106 | 279 | 2.6× |
| diag | spawn_true_x50 | 1 | 19 | 76 | 4.0× |
| diag | spawn_layerfs_version_x20 | 1 | 30 | 372 | 12.4× |
| diag | sys_read64_200k | 1 | 69 | 114 | 1.7× |
| diag | sys_stat_ext4_10k | 1 | 28 | 268 | 9.6× |
| diag | disk_write_4k_x200_buffered | 1 | 1.0 | 5.0 | 5.0× |
| diag | disk_write_4k_x200_dsync | 1 | 160 | 1,927 | 12.0× |
| diag | disk_fsync_x50 | 1 | 55 | 587 | 10.7× |

Ratio over 10 phases: median 9.9×, min 1.7×, max 40.3×

- Docker: HOST docker Docker Desktop 6.12.76-linuxkit image=sha256:86352685867645544e0bb95249e2dad20ba72ac1395fa699c7298cefcfc5015b cpus=4 memMiB=3072; WALL_MS 946; CONTAINER_MEM 2.359MiB / 3GiB
- unkernel: HOST unkernel 0.3.0-261202-b033dc7 node v24.21.0 cpus=4 memMiB=3072 jit=true script=diag.sh data=/data; BOOT_MS 460; WALL_MS 17694; NODE_MAXRSS_KB 682240
