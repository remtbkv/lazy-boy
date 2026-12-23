"""The tests' PATH stubs (rclone), without a new executable per test.

macOS assesses an executable file the first time it is exec'd: on Rem's Mac a new two-line shell
script took 2.8-4.7 s to start once and 0.00-0.04 s after (lane 72711, Dec 23, 2026). Every test
wrote its own stub, so the 68 backup tests spent ~156 s starting stubs. Here a stub's body goes in
`<bindir>/<name>.sh`, a plain file run by /bin/sh, and `<bindir>/<name>` is a symlink to one
launcher made once per test process; the script under test still finds `<name>` on PATH.
"""
import atexit, os, shutil, tempfile

_launcher = None


def _get_launcher():
    global _launcher
    if _launcher is None:
        d = tempfile.mkdtemp(prefix="lb-stub-launcher-")
        atexit.register(shutil.rmtree, d, True)
        path = os.path.join(d, "launcher")
        with open(path, "w") as f:
            # $0 is the path the stub was exec'd through (the symlink), so this runs its body.
            f.write('#!/bin/sh\nexec /bin/sh "$0.sh" "$@"\n')
        os.chmod(path, 0o755)
        _launcher = path
    return _launcher


def install_stub(bindir, body, name="rclone"):
    """Make `<bindir>/<name>` run `body` (sh). A second call for the same stub replaces the body."""
    with open(os.path.join(bindir, name + ".sh"), "w") as f:
        f.write(body)
    link = os.path.join(bindir, name)
    if not os.path.lexists(link):
        os.symlink(_get_launcher(), link)
    return link
