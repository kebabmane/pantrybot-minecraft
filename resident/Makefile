.PHONY: test

test:
	sudo /usr/bin/docker run --rm --init --network none --user 996:988 --cap-drop ALL --security-opt no-new-privileges --read-only --memory 256m --memory-swap 256m --cpus 1 --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev,size=32m -e PYTHONDONTWRITEBYTECODE=1 -v "$(CURDIR):/app:ro" -w /app python@sha256:e32be0e55814a08977501ca863271d9bd02443710db8f2afaf8372e2c4508530 python -m unittest -v
