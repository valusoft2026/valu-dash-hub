import sys, glob, numpy as np, soundfile as sf, json
sys.argv = [sys.argv[0]] + sys.argv[1:]
from microwakeword.inference import Model
W, MP = sys.argv[1], sys.argv[2]
CUTS = list(range(150, 256, 2)); WIN = 5
def wakes(pr, cut):
    n, ign, buf = 0, 0, []
    for p in pr:
        if ign > 0: ign -= 1; continue
        buf.append(p); buf = buf[-WIN:]
        if len(buf) == WIN and sum(buf) / WIN > cut: n += 1; buf = []; ign = 33
    return n
m = Model(MP); n = np.zeros(len(CUTS), int); secs = 0
for f in sorted(glob.glob('test/talk/*.wav')):
    x, sr = sf.read(f, dtype='float32'); secs += len(x) / sr
    pr = np.clip(np.round(np.array(m.predict_clip(x, step_ms=10)) * 256), 0, 255).astype(int)
    n += np.array([wakes(pr, c) for c in CUTS])
print(W, MP.split('/')[0], f"{secs/3600:.2f} h", {c: round(v / (secs / 3600), 1) for c, v in zip(CUTS, n) if c in (200, 220, 230, 240, 244, 248, 252)})
json.dump({"cuts": CUTS, "per_hour": (n / (secs / 3600)).tolist(), "hours": secs / 3600}, open(f"talk_{W}_{MP.split('/')[0]}.json", "w"))
