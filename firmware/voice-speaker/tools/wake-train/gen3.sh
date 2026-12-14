cd "$WAKE"/psg
G() { ../gvenv/bin/python -m piper_sample_generator "$1" --model models/en_US-libritts_r-medium.pt --max-samples $2 --batch-size 100 --length-scales 0.75 0.9 1.0 1.15 1.3 --noise-scales 0.5 0.667 0.85 --noise-scale-ws 0.6 0.8 0.95 --slerp-weights 0.2 0.5 0.8 --output-dir "$3" > /dev/null 2>&1; echo "$1 → $(ls $3 | wc -l)"; }
i=100; for p in 'dash' 'a dash of salt' 'the dash cam' 'the dashboard' 'dashed out the door' 'hey Dan' 'hey dad' 'hey Dad, dash' 'hey Danny' 'hey, that happens' 'hey there' \
  'value' 'the value meal' 'hey Val' 'Valerie' 'hey Valerie' 'valuable' 'great value' 'hey Sal' 'hey Lou' 'hey you' 'value of the house'; do
  i=$((i+1)); G "$p" 600 ../neg/hard/$i; done
echo GEN3-DONE
