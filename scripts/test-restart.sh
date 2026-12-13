#!/bin/sh
# 从仓库根目录运行，不操作真实服务。
OFM_LIB_ONLY=1
OFM_MODDIR=$PWD/module
. "$OFM_MODDIR/common/ofmctl.sh"
svc_stop() { echo stopping; return "$stop_rc"; }
svc_start() { echo starting; return "$start_rc"; }
stop_rc=1 start_rc=0
out=$(svc_restart) && exit 1
[ "$out" = '停止阶段：stopping' ] || exit 1
stop_rc=0
out=$(svc_restart) && [ "$out" = starting ] || exit 1
start_rc=1
out=$(svc_restart) && exit 1
[ "$out" = starting ] || exit 1
echo 'restart: PASS'
