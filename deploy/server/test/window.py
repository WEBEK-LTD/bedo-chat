"""window.py <folder> <command...>: a terminal window in which a command runs.

What it shows is written to <folder>/shown. What is put into <folder>/type is typed. Killing this program closes the
window, as when the owner closes the page with the terminal. <folder>/exit gets the command's exit code.
"""
import os
import pty
import select
import sys
import time

folder = sys.argv[1]
os.makedirs(folder)
child, terminal = pty.fork()
if child == 0:
    os.execvp(sys.argv[2], sys.argv[2:])
shown = open(f'{folder}/shown', 'ab', buffering=0)
typed = f'{folder}/type'
while True:
    if select.select([terminal], [], [], 0.1)[0]:
        try:
            data = os.read(terminal, 65536)
        except OSError:
            break
        if not data:
            break
        shown.write(data)
    if os.path.exists(typed):
        time.sleep(0.05)
        with open(typed, 'rb') as file:
            os.write(terminal, file.read())
        os.remove(typed)
code = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]) if hasattr(os, 'waitstatus_to_exitcode') else os.waitpid(child, 0)[1] >> 8
with open(f'{folder}/exit', 'w') as file:
    file.write(str(code))
