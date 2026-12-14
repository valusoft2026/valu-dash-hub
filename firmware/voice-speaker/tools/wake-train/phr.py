import subprocess, numpy as np, soundfile as sf, sys, os
from microwakeword.inference import Model
P = ["Hey Dan", "Hey, that happens", "Add a dash of patience", "Let's dash over to sports", "the dash cam keeps turning off", "the dashboard in the new trucks",
     "Hey there, it's Valerie", "the value meal", "Hey Val, did you see the news", "Valuable savings", "The value of the house", "We dashed out the door",
     "Hey kids, ask your dad", "Hey Sasha, hey Josh, hey Jack", "Hey, hey, hey!", "Hey Wally, hey Lou, hey Hal", "Hey Siri, hey Google, hey Alexa", "Great value for the money",
     "fifty yard dash", "Hey look, it's raining", "The volume is too high", "Hey you know what"]
V = ["Albert", "Daniel", "Karen", "Moira", "Rishi", "Samantha", "Fred", "Tessa"]
models = {w: sys.argv[i + 1] for i, w in enumerate(["dash", "valu"])}
for p in P:
    row = []
    for w, mp in models.items():
        mx = []
        for v in V:
            f = f"phr/{abs(hash((p, v))) % 10**8}.wav"
            if not os.path.exists(f): subprocess.run(["say", "-v", v, "--file-format=WAVE", "--data-format=LEI16@16000", "-o", f, p])
            x, _ = sf.read(f, dtype="float32"); x = np.concatenate([np.zeros(16000, np.float32), x, np.zeros(8000, np.float32)])
            pr = np.array(Model(mp).predict_clip(x, step_ms=10)) * 256
            pr = np.convolve(pr, np.ones(5) / 5, "valid"); mx.append(pr[33:].max() if len(pr) > 33 else 0)
        row.append(f"{w}: {sum(1 for m in mx if m > 240)}/8 over 240 (max {max(mx):.0f})")
    print(f"{p:42s} " + " | ".join(row), flush=True)
