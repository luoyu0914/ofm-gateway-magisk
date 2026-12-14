"""用临时目录和模拟启停测试队列，不需要 root 或设备上的 OFM。"""
import os
from pathlib import Path
import shutil
import subprocess as sp
import tempfile
import time


MODULE = Path(__file__).resolve().parents[1] / 'module'
SHELL = os.environ.get('TEST_SHELL', 'sh')


def wait_for(check, timeout=8):
    end = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < end, '等待守护进程超时'
        time.sleep(0.05)


def test_daemon():
    with tempfile.TemporaryDirectory() as tmp:
        mod = Path(tmp) / 'module'
        data = Path(tmp) / 'data'
        control = data / 'control'
        queue = control / 'queue'
        wake = control / 'ofmd.lock/wake'
        want = control / 'want_running'
        shutil.copytree(MODULE / 'common', mod / 'common')
        (mod / 'config.sh').write_text('DATA_DIR="$OFM_MODDIR/../data"\nAUTOSTART=0\nLAN=0\n')
        ctl = mod / 'common/ofmctl.sh'
        # 即使守护进程意外退出、客户端走直接执行的兜底分支，也不能进入真实运行时。
        (mod / 'common/runtime.sh').write_text('exit 1\n')
        daemon = mod / 'common/ofmd.sh'
        # 只在测试副本中替换执行动作，保留实际的判活、投递、结果与意图逻辑。
        marker = '# ---- 启动 ----'
        source = daemon.read_text()
        assert marker in source
        daemon.write_text(source.replace(marker, '''
svc_start() { echo start >>"$DATA_DIR/events"; echo started; }
svc_stop() { echo stop >>"$DATA_DIR/events"; echo stopped; }
'''))
        env = dict(os.environ, OFM_MODDIR=str(mod), OFM_DAEMON_SOURCE='boot', OFM_LIB_ONLY='0')

        def cli(*args):
            return sp.check_output([SHELL, ctl, *args], env=env, text=True, timeout=12).strip()

        proc = sp.Popen([SHELL, daemon], env=env)
        try:
            wait_for(want.exists)
            time.sleep(0.2)
            assert proc.poll() is None and want.read_text().strip() == '0'
            assert cli('running') == 'running=0'
            pidfile = data / 'ofm.pid'
            pidfile.write_text(str(proc.pid) + '\n')
            assert cli('running') == 'running=0'  # 活着但不是服务
            pidfile.unlink()
            assert 'running=1' in cli('daemon', 'status').splitlines()
            start = time.monotonic()
            assert ' rc=0 msg=started' in cli('submit', 'start', '8')
            elapsed = time.monotonic() - start
            if os.environ.get('EXPECT_FIFO') is not None:
                assert wake.is_fifo() == (os.environ['EXPECT_FIFO'] == '1')
            if wake.is_fifo():
                assert elapsed < 3, '未被 FIFO 及时唤醒'
            assert want.read_text().strip() == '1'
            events = data / 'events'
            # 模拟启动后进程消失，下一次超时应触发自动拉起。
            wait_for(lambda: events.read_text().count('start') >= 2)
            assert ' rc=0 msg=stopped' in cli('submit', 'stop', '8')
            assert want.read_text().strip() == '0'
            # 旧客户端没有唤醒通知，同一轮仍需处理多个请求。
            for n in ('one', 'two'):
                (queue / (n + '.req')).write_text('stop\n')
            wait_for(lambda: (queue / 'two.res').exists())
            assert (queue / 'one.res').read_text().strip() == '0 stopped'
            assert events.read_text().splitlines()[-3:] == ['stop'] * 3
            assert not list(queue.glob('*.req'))
            logs = data / 'logs'
            (logs / 'ofm-2000-01-01.log').write_bytes(b'abc')
            assert 'day=2000-01-01 size=3' in cli('log-days').splitlines()
            assert cli('log-days', 'dates').splitlines()[-1] == 'day=2000-01-01'
            print(f'daemon: {SHELL} fifo={wake.is_fifo()} submit={elapsed:.3f}s PASS')
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=7)
                except sp.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise
        assert proc.returncode == 0 and not wake.exists() and not (control / 'ofmd.pid').exists()


if __name__ == '__main__':
    test_daemon()
