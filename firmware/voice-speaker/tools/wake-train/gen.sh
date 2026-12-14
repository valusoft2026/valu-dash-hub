cd "$WAKE/psg"
G() { ../gvenv/bin/python -m piper_sample_generator "$1" --model models/en_US-libritts_r-medium.pt --max-samples $2 --batch-size 100 --length-scales 0.75 0.9 1.0 1.1 1.3 --noise-scales 0.5 0.667 0.85 --noise-scale-ws 0.6 0.8 0.95 --slerp-weights 0.3 0.5 0.7 --output-dir "$3" > /dev/null 2>&1; echo "$1 → $(ls $3 | wc -l)"; }
G 'hey dash' 3000 ../pos/dash/a; G 'hey, dash!' 2000 ../pos/dash/b; G 'hay dash' 1000 ../pos/dash/c
G 'hey value' 3000 ../pos/valu/a; G 'hey, valu!' 2000 ../pos/valu/b; G 'hey val you' 1000 ../pos/valu/c
i=0; for p in 'hey dad' 'hey josh' 'hey jack' 'hey dashboard' 'dash' 'dash cam' 'a dash of salt' 'hey that' 'hey cash' 'hey trash' 'hey stash' 'hey splash' 'hey dashing' 'hey dish' 'hey dusk' 'hey dutch' 'the dash' 'hey Sasha' 'okay dash' 'hey ash' \
  'value' 'hey val' 'hey Sally' 'hey Hal' 'hey valley' 'hey volume' 'hey Valerie' 'great value' 'hey ballot' 'hey Nalu' 'hey you' 'hey Lou' 'hey Wally' 'the value of' 'hey Alexa' 'hey Siri' 'hey Google' 'hey there' 'hey Dan' 'hey Valu Dash look'; do
  i=$((i+1)); G "$p" 150 ../neg/conf/$i; done
echo GEN-DONE
