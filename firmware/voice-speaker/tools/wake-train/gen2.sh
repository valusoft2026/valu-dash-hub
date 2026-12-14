cd "$WAKE"/psg
G() { ../gvenv/bin/python -m piper_sample_generator "$1" --model models/en_US-libritts_r-medium.pt --max-samples $2 --batch-size 100 --length-scales 0.7 0.85 1.0 1.15 1.4 --noise-scales 0.4 0.6 0.8 1.0 --noise-scale-ws 0.5 0.7 0.9 1.0 --slerp-weights 0.1 0.25 0.5 0.75 0.9 --output-dir "$3" > /dev/null 2>&1; echo "$1 → $(ls $3 | wc -l)"; }
G 'hey dash.' 2000 ../pos/dash/d; G 'Hey Dash?' 2000 ../pos/dash/e
G 'hey value.' 2000 ../pos/valu/d; G 'Hey, Valu?' 2000 ../pos/valu/e
i=40; for p in 'hey dad' 'hey Dash cam' 'hey that is' 'hey stash it' 'they dash' 'okay, dash' 'hey Dave' 'hey Josh' 'pay cash' 'hey, rash' 'hey, Dutch' 'day pass' 'hey Valley girl' 'hey Val' 'hey Sally' 'hey Hal' 'hey Valerie' 'valuable' 'hey, volume up' 'they value' 'hey ballot' 'hey Lou' 'hey, value meal'; do
  i=$((i+1)); G "$p" 150 ../neg/conf/$i; done
echo GEN2-DONE
