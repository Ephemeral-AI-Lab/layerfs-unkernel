export LAYERFS_ROOT=/data/lfs/root; L=/data/lfs/bin/layerfs
$L workspace mount st/p work --host --json || $L workspace status host:work --detail
$L workspace unmount host:work --detail
echo "--- mounts"; grep fuse /proc/mounts
echo "--- log"; $L home log 2>&1 | tail -25
echo "--- fusermount3 -u test"; mkdir -p /tmp/x; P=/data/lfs/root/home/sandbox/host/workspaces/work; fusermount3 -u "$P"; echo rc=$?
