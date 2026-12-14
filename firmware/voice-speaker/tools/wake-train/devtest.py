# On-device test: plays clips through the Mac's speaker while reading the speaker's USB log, counts "[waketest]" hits.
# usage: devtest.py <wake name> <out.json> pos:<glob> [neg:<glob>]   (the speaker must already be in "VS waketest <name>")
import serial, time, sys, glob, subprocess, threading, re, json, soundfile as sf
name, out = sys.argv[1], sys.argv[2]
P = '/dev/cu.usbmodem1101'
s = serial.Serial(); s.port = P; s.baudrate = 115200; s.timeout = 0.1; s.dtr = False; s.rts = False; s.open()
hits = []; lines = []; seen = []; stop = False
import os; EXTRA = [c for c in os.environ.get('VS_EXTRA', '').split(';') if c]
def rd():
    buf = b''
    while not stop:
        try: buf += s.read(4096)
        except Exception: time.sleep(0.2); continue
        while b'\n' in buf:
            l, buf = buf.split(b'\n', 1); t = time.time(); l = l.decode('utf8', 'replace')
            seen.append(l)
            if '[waketest]' in l and 'heard' in l: hits.append(t)
            if 'ms per inference' in l or 'Guru' in l or 'abort' in l: lines.append(l.strip()[:160])
threading.Thread(target=rd, daemon=True).start()
time.sleep(3)
# wait until the speaker is idle (a reboot on open shows "hello"), then switch and confirm
t0 = time.time()
while time.time() - t0 < 25 and not any('hello' in l or 'ready' in l for l in seen): time.sleep(0.5)
for c in EXTRA: s.write((c + '\n').encode()); time.sleep(1)
for attempt in range(3):
    seen.clear(); s.write(f'VS waketest {name}\n'.encode()); time.sleep(3)
    if any(('wake ' in l and 'speech pipeline' in l) for l in seen) and not any("couldn't pause" in l for l in seen): break
    print("switch not confirmed, retrying:", [l for l in seen if 'wake' in l][-3:], flush=True)
time.sleep(3); hits.clear()
res = {"name": name}
for arg in sys.argv[3:]:
    kind, g = arg.split(':', 1)
    files = sorted(glob.glob(g))
    if kind == 'pos':
        got = 0; per = []
        for f in files:
            t0 = time.time(); subprocess.run(['afplay', f]); time.sleep(2.0); t1 = time.time()
            h = [x for x in hits if t0 <= x <= t1]; got += 1 if h else 0; per.append((f.split('/')[-1], len(h)))
        res['pos'] = {"played": len(files), "detected": got, "per": per}
        print(f"{name}: {got}/{len(files)} detected", flush=True)
    else:
        t0 = time.time(); secs = 0
        for f in files: secs += sf.info(f).duration; subprocess.run(['afplay', f])
        time.sleep(2); n = len([x for x in hits if x >= t0])
        res['neg'] = {"seconds": secs, "false_wakes": n, "per_hour": n / (secs / 3600)}
        print(f"{name}: {n} false wakes in {secs/60:.1f} min ({n/(secs/3600):.1f}/h)", flush=True)
time.sleep(1); stop = True
res['log'] = lines
json.dump(res, open(out, 'w'), indent=1)
print("\n".join(lines))
