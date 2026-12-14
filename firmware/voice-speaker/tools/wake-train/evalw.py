# Held-out evaluation of one streaming wake word model, the way the speaker runs it: uint8 probability per 30 ms,
# averaged over WIN inferences, a wake when the average > cutoff; after a wake 1 s is ignored (state refills).
# usage: evalw.py <word dash|valu> <model.tflite>  → results_<word>.json + a printed table
import sys, os, glob, json, random
import numpy as np, soundfile as sf
from microwakeword.inference import Model
from microwakeword.audio.audio_utils import generate_features_for_clip
from mmap_ninja.ragged import RaggedMmap

W, MP = sys.argv[1], sys.argv[2]
ROOT = os.path.dirname(os.path.abspath(__file__)); os.chdir(ROOT)
rng = np.random.default_rng(7); random.seed(7)
WIN = 5
CUTS = list(range(150, 256, 2))
SHOW = (200, 220, 230, 236, 240, 244, 248, 250, 252)
NOVELTY = {"Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos", "Good News", "Jester", "Organ", "Superstar", "Trinoids", "Whisper", "Wobble", "Zarvox"}

def probs_of(audio, m=None):
    m = m or Model(MP)
    p = m.predict_clip(audio, step_ms=10)
    return np.clip(np.round(np.array(p) * 256), 0, 255).astype(np.int32)

def wakes(pr, cut):
    n, i, ign, buf = 0, 0, 0, []
    while i < len(pr):
        if ign > 0: ign -= 1; i += 1; continue
        buf.append(pr[i]); buf = buf[-WIN:]
        if len(buf) == WIN and sum(buf) / WIN > cut: n += 1; buf = []; ign = 33
        i += 1
    return n

def rms(x): return float(np.sqrt(np.mean(x.astype(np.float64) ** 2)) + 1e-9)
def load(f):
    x, sr = sf.read(f, dtype='float32')
    if x.ndim > 1: x = x.mean(1)
    assert sr == 16000, f
    return x

# --- simulated room: direct sound 1/d, diffuse tail (RT60) with constant energy → farther = more reverberant, quieter
def rir(d, rt60):
    n = int(rt60 * 16000); t = np.arange(n) / 16000
    tail = rng.standard_normal(n) * np.exp(-6.9 * t / rt60)
    tail[:int(0.003 * 16000)] = 0
    tail *= 0.18 / np.sqrt(np.sum(tail ** 2))          # diffuse energy, the same anywhere in the room
    h = tail; h[0] += 1.0 / max(d, 0.3)
    return h
def place(x, d, rt60=0.5):
    y = np.convolve(x, rir(d, rt60))[:len(x) + int(0.3 * 16000)]
    return y

TV = [l.split('\t')[0] for l in open('audioset_test_16k/labels.tsv') if any(k in l for k in ('Speech', 'Television', 'Radio', 'Narration', 'Conversation'))]
NOISE = [l.split('\t')[0] for l in open('audioset_test_16k/labels.tsv') if not any(k in l for k in ('Speech', 'Television', 'Radio', 'Narration', 'Conversation', 'Singing', 'Music'))]
def bg_clip(names, n):
    out = np.zeros(0, np.float32)
    while len(out) < n: out = np.concatenate([out, load('audioset_test_16k/' + random.choice(names))])
    return out[:n]

def mix(sig, bg, snr):
    if bg is None: return sig
    g = rms(sig) / (rms(bg) * 10 ** (snr / 20)); return sig + bg * g

voices = [l.strip().split('|')[0] for l in open('voices.txt')]
pos = []
for f in sorted(glob.glob(f'test/pos/{W}/*.wav'), key=lambda p: int(os.path.basename(p)[:-4])):
    k = int(os.path.basename(f)[:-4]) - 1
    if voices[k // 3] in NOVELTY: continue
    x = load(f)
    if len(x) < 1600: continue
    pos.append(x)
print(W, "held-out positives:", len(pos), "(macOS voices — not the training TTS)", flush=True)

CONDS = [("1 m, quiet", 1.0, None, None), ("3 m, quiet", 3.0, None, None), ("5 m, quiet", 5.0, None, None),
         ("3 m, noise 10 dB", 3.0, NOISE, 10), ("3 m, noise 5 dB", 3.0, NOISE, 5), ("3 m, noise 0 dB", 3.0, NOISE, 0),
         ("3 m, TV/talk 10 dB", 3.0, TV, 10), ("3 m, TV/talk 5 dB", 3.0, TV, 5)]
res = {"word": W, "model": MP, "win": WIN, "cuts": CUTS, "pos": {}, "fa": {}}
for name, d, bgl, snr in CONDS:
    hits = np.zeros(len(CUTS), int)
    for x in pos:
        x = x / (rms(x) + 1e-9) * 0.05                      # talking level at 1 m ≈ -26 dBFS rms
        y = place(x, d)
        y = np.concatenate([np.zeros(16000, np.float32), y, np.zeros(8000, np.float32)])
        bg = bg_clip(bgl, len(y)) if bgl else rng.standard_normal(len(y)).astype(np.float32) * 0.0003   # quiet room
        if bgl:
            sig_part = y[16000:16000 + len(x)]
            g = rms(sig_part) / (rms(bg) * 10 ** (snr / 20)); y = y + bg * g
        else: y = y + bg
        pr = probs_of(np.clip(y, -1, 1).astype(np.float32))
        hits += np.array([1 if wakes(pr, c) > 0 else 0 for c in CUTS])
    res["pos"][name] = (hits / len(pos)).tolist()
    print(name, "recall@", {c: round(h / len(pos), 3) for c, h in zip(CUTS, hits) if c in SHOW}, flush=True)

# --- false wakes per hour on held-out negatives
def fa_stream(chunks, label):
    m = Model(MP); n = np.zeros(len(CUTS), int); secs = 0
    for x in chunks:
        secs += len(x) / 16000
        pr = probs_of(x, m)
        n += np.array([wakes(pr, c) for c in CUTS])
    res["fa"][label] = {"hours": secs / 3600, "per_hour": (n / (secs / 3600)).tolist()}
    print(label, f"{secs/3600:.2f} h", "FA/h@", {c: round(v / (secs / 3600), 2) for c, v in zip(CUTS, n) if c in SHOW}, flush=True)

fa_stream([load('audioset_test_16k/' + f) for f in TV], "TV / radio / talk (AudioSet, held out)")
fa_stream([load(f) for f in sorted(glob.glob('fma_test_16k/*.wav'))], "music (FMA, held out)")
fa_stream([load(f) for f in sorted(glob.glob('test/talk/*.wav'))], "talk with near-misses (dash, value, hey…)")
# dinner-party recordings (precomputed features, held out from training)
m = Model(MP); n = np.zeros(len(CUTS), int); frames = 0
for d in glob.glob('negative_datasets/dinner_party_eval/*/*mmap') + glob.glob('negative_datasets/dinner_party_eval/*mmap'):
    for spec in RaggedMmap(d):
        frames += len(spec)
        p = m.predict_spectrogram(spec)
        pr = np.clip(np.round(np.array(p) * 256), 0, 255).astype(np.int32)
        n += np.array([wakes(pr, c) for c in CUTS])
hrs = frames * 0.01 / 3600
res["fa"]["dinner party (held out)"] = {"hours": hrs, "per_hour": (n / max(hrs, 1e-9)).tolist()}
print("dinner party", f"{hrs:.2f} h", "FA/h@", {c: round(v / max(hrs, 1e-9), 2) for c, v in zip(CUTS, n) if c in SHOW}, flush=True)
json.dump(res, open(f'results_{W}_' + MP.split('/')[0] + '.json', 'w'), indent=1)
print("EVAL-DONE", W)
