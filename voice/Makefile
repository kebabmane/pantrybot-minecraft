DOCKER ?= docker
.PHONY: build test
build:
	$(DOCKER) build --target runtime -t local/pantrybot-voice:candidate .
test:
	$(DOCKER) build --target verify -t local/pantrybot-voice:verify .
	$(DOCKER) run --rm --init --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 512m --cpus 2 --pids-limit 128 --tmpfs /tmp:rw,exec,nosuid,nodev,size=64m local/pantrybot-voice:verify
