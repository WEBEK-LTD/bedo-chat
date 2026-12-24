"""type.py <answer> <command...>: runs a command in a terminal and types the answer when it asks for one. When it asks
again, the answer was not understood: then it gets a no, so that a test fails instead of waiting for ever."""
import os
import pty
import sys

asked = 0


def read(terminal):
    global asked
    data = os.read(terminal, 4096)
    for _ in range(data.count(b'Type yes or no: ')):
        asked += 1
        os.write(terminal, (os.fsencode(sys.argv[1]) if asked == 1 else b'no') + b'\n')
    return data


sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[2:], read)))
