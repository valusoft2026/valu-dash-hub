import yaml, sys
W, steps = sys.argv[1], int(sys.argv[2])
c = {"window_step_ms": 10, "train_dir": f"trained/{W}", "batch_size": 128, "eval_step_interval": 1000, "clip_duration_ms": 1500,
     "target_minimization": 0.9, "minimization_metric": None, "maximization_metric": "average_viable_recall",
     "features": [
        {"features_dir": f"feat/{W}/pos", "sampling_weight": 2.0, "penalty_weight": 1.0, "truth": True, "truncation_strategy": "truncate_start", "type": "mmap"},
        {"features_dir": f"feat/{W}/conf", "sampling_weight": 3.0, "penalty_weight": 1.0, "truth": False, "truncation_strategy": "truncate_start", "type": "mmap"},
        {"features_dir": "negative_datasets/speech", "sampling_weight": 10.0, "penalty_weight": 1.0, "truth": False, "truncation_strategy": "random", "type": "mmap"},
        {"features_dir": "negative_datasets/dinner_party", "sampling_weight": 10.0, "penalty_weight": 1.0, "truth": False, "truncation_strategy": "random", "type": "mmap"},
        {"features_dir": "negative_datasets/no_speech", "sampling_weight": 5.0, "penalty_weight": 1.0, "truth": False, "truncation_strategy": "random", "type": "mmap"},
        {"features_dir": "negative_datasets/dinner_party_eval", "sampling_weight": 0.0, "penalty_weight": 1.0, "truth": False, "truncation_strategy": "split", "type": "mmap"}],
     "training_steps": [steps], "positive_class_weight": [1], "negative_class_weight": [20], "learning_rates": [0.001],
     "time_mask_max_size": [0], "time_mask_count": [0], "freq_mask_max_size": [0], "freq_mask_count": [0]}
yaml.dump(c, open(f"cfg_{W}.yaml", "w"))
