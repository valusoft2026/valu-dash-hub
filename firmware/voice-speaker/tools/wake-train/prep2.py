# Features for one wake word: augmented positives (train/val/test) + augmented confusable phrases (negatives).
# usage: prep.py <word: dash|valu>
import os, sys, glob, shutil
from mmap_ninja.ragged import RaggedMmap
from microwakeword.audio.augmentation import Augmentation
from microwakeword.audio.clips import Clips
from microwakeword.audio.spectrograms import SpectrogramGeneration

W = sys.argv[1]
ROOT = os.path.dirname(os.path.abspath(__file__))
os.chdir(ROOT)
BG = [d for d in ['audioset_16k', 'fma_16k'] if os.path.isdir(d)]
print("backgrounds:", BG, flush=True)

def aug():
    return Augmentation(augmentation_duration_s=3.2,
        augmentation_probabilities={"SevenBandParametricEQ": 0.1, "TanhDistortion": 0.1, "PitchShift": 0.1, "BandStopFilter": 0.1,
                                    "AddColorNoise": 0.1, "AddBackgroundNoise": 0.9, "Gain": 1.0, "RIR": 0.7},
        impulse_paths=['mit_rirs'], background_paths=BG, background_min_snr_db=-5, background_max_snr_db=15,
        min_jitter_s=0.195, max_jitter_s=0.205)

def build(src_dir, out_root, name, splits):
    clips = Clips(input_directory=src_dir, file_pattern='**/*.wav', max_clip_duration_s=None, remove_silence=False,
                  random_split_seed=10, split_count=0.1)
    a = aug()
    for split, sname, rep, slide in splits:
        out = os.path.join(out_root, split, name)
        if os.path.exists(out): shutil.rmtree(out)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        sg = SpectrogramGeneration(clips=clips, augmenter=a, slide_frames=slide, step_ms=10)
        RaggedMmap.from_generator(out_dir=out, sample_generator=sg.spectrogram_generator(split=sname, repeat=rep), batch_size=100, verbose=False)
        print(W, src_dir, split, "done", flush=True)

S3 = [("training", "train", 2, 10), ("validation", "validation", 1, 10), ("testing", "test", 1, 1)]
build(f'pos/{W}', f'feat2/{W}/pos', 'wakeword_mmap', S3)
# confusable phrases ("hey dad", "dashboard", "value", …): only the ones that don't contain this wake word
cdir = f'negconf2_{W}'
if os.path.exists(cdir): shutil.rmtree(cdir)
os.makedirs(cdir)
for d in sorted(glob.glob('neg/conf/*')):
    if os.path.basename(d) in ('40', '42', '60', '63'): continue   # contain the wake phrase itself
    os.symlink(os.path.abspath(d), os.path.join(cdir, os.path.basename(d)))
for d in sorted(glob.glob('neg/hard/*')):                 # 600 each of what v1 fell for: "dash", "dash cam", "hey Dan", "Valerie", …
    os.symlink(os.path.abspath(d), os.path.join(cdir, 'h' + os.path.basename(d)))
other = 'valu' if W == 'dash' else 'dash'               # the other wake word mustn't wake this one
os.symlink(os.path.abspath(f'pos/{other}/a'), os.path.join(cdir, 'other'))
build(cdir, f'feat2/{W}/conf', 'conf_mmap', [("training", "train", 1, 10), ("validation", "validation", 1, 10), ("testing", "test", 1, 1)])
print("PREP-DONE", W, flush=True)
