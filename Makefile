# ARCADIA developer entry points. Web stack = Docker; robotics = native ROS 2 + Webots.
SHELL := /bin/bash
ROS_DISTRO ?= lyrical
WS := robotics/ros2_ws
# the dashboard port of this install (setup.sh picks another one when 8080 is taken)
PORT := $(or $(shell sed -n 's/^HTTP_PORT=//p' .env 2>/dev/null | tail -1),8080)
API_URL ?= http://localhost:$(PORT)/api
export WEBOTS_HOME ?= $(HOME)/opt/webots
export CYCLONEDDS_URI ?= file://$(CURDIR)/robotics/config/cyclonedds.xml

.PHONY: help up down logs ps web-build backend-dev backend-test frontend-dev frontend-build \
        robotics-build sim sim-headless sim-agent-install sim-agent-uninstall sim-agent-logs seed-demo clean

help:
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

up: ## Start the containerised web stack (Caddy, API, Celery, React, Postgres, Redis)
	docker compose up -d --build
	@echo "Dashboard: http://localhost:$(PORT)   API docs: http://localhost:$(PORT)/api/docs"

down: ## Stop the web stack
	docker compose down

logs: ## Tail web-stack logs
	docker compose logs -f --tail=100 api worker beat caddy

ps: ## Show container status
	docker compose ps

backend-dev: ## Run the API natively against the compose Postgres/Redis (hot reload)
	scripts/dev_backend.sh foreground

backend-test: ## Run backend unit tests
	cd backend && .venv/bin/python -m pytest -q

frontend-dev: ## Vite dev server with API proxy to :8000
	cd frontend && npm run dev

frontend-build: ## Production build of the dashboard
	cd frontend && npm run build

robotics-build: ## colcon build of the ROS 2 workspace (native)
	source /opt/ros/$(ROS_DISTRO)/setup.bash && cd $(WS) && \
	colcon build --symlink-install --cmake-args -DCMAKE_BUILD_TYPE=Release

sim: ## Launch Webots + fleet controllers + rosbridge + diagnostics (native)
	source /opt/ros/$(ROS_DISTRO)/setup.bash && source $(WS)/install/setup.bash && \
	ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST ros2 launch arcadia_bringup arcadia.launch.py api_url:=$(API_URL)

sim-headless: ## Launch the ROS 2 fleet without the Webots GUI (minimised, no rendering)
	source /opt/ros/$(ROS_DISTRO)/setup.bash && source $(WS)/install/setup.bash && \
	ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST ros2 launch arcadia_bringup arcadia.launch.py gui:=false api_url:=$(API_URL)

sim-agent-install: ## Auto-start/stop the native simulation with `docker compose up -d` / `down` (systemd user service)
	scripts/sim_agent.sh install

sim-agent-uninstall: ## Remove the sim agent (start the simulation by hand with `make sim` again)
	scripts/sim_agent.sh uninstall

sim-agent-logs: ## Follow the sim agent and simulation log
	scripts/sim_agent.sh logs

seed-demo: ## Create, plan and activate a demo farm through the API
	ARCADIA_API=$(API_URL) python3 scripts/seed_demo.py

clean: ## Remove build artefacts
	rm -rf $(WS)/build $(WS)/install $(WS)/log frontend/dist
