"""type.py <answer> <command...>: runs a command in a terminal and types the answer when it asks for one."""
import os
import pty
import sys

typed = False


def read(terminal):
    global typed
    data = os.read(terminal, 4096)
    if not typed and b'Type yes or no: ' in data:
        typed = True
        os.write(terminal, sys.argv[1].encode() + b'\n')
    return data


sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[2:], read)))
