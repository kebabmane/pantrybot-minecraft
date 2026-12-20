.PHONY: test build verify-image support-image
DOCKER := $(shell if [ "$$(id -u)" = 0 ]; then printf /usr/bin/docker; else printf 'sudo -n /usr/bin/docker'; fi)
NODE_LIMITS = --rm --init --user 996:988 --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 4g --memory-swap 4g --cpus 2 --pids-limit 512 --tmpfs /tmp:rw,exec,nosuid,nodev,size=512m -e HOME=/tmp -e TMPDIR=/tmp

build:
	sh resident/build-resident.sh resident

verify-image:
	sh resident/build-resident.sh verify

support-image:
	$(DOCKER) build -f Dockerfile.support-tests -t local/minecraft-agent-resident:support-tests .

test: verify-image support-image
	$(DOCKER) run $(NODE_LIMITS) --entrypoint sh local/minecraft-agent-resident:verify -ec 'npm run lint && npm run format:check && timeout 240 node --test --test-concurrency=4 "test/**/*.test.js" && node --test /pilot/observability/test_ui.cjs'
	$(DOCKER) run $(NODE_LIMITS) -w /pilot/stack/mineflayer --entrypoint sh local/minecraft-agent-resident:verify -ec 'npm run mocha_test -- test/minecraft263Test.js test/minecraft263IntegrationTest.js'
	$(DOCKER) run --rm --init --user 996:988 --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 256m --memory-swap 256m --cpus 1 --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev,size=32m local/minecraft-agent-resident:support-tests
	$(MAKE) -C voice DOCKER='$(DOCKER)' test
