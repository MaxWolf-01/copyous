# Constants
NAME := copyous
UUID := copyous@boerdereinar.dev

# Directories
SRC_DIR := src
DIST_DIR := dist
DIST_ZIP := $(DIST_DIR)/$(UUID).zip
TSC := $(DIST_DIR)/extension.js

DIST_PATH := $(shell pwd)/$(DIST_DIR)
PO_PATH := $(shell pwd)/resources/po
ICONS_PATH := $(shell pwd)/resources/icons

DATABASE := $(DIST_PATH)/database/test.db

SRC = $(shell find $(SRC_DIR) -name '*.ts')

# Load variables in .env file
ifneq ($(RELEASE), 1)
-include .env
endif

# Default to test database
DBPATH ?= $(DATABASE)

# Disable test database if sqlite3 is not installed
ifeq ($(DBPATH),$(DATABASE))
ifeq (, $(shell command -V sqlite3))
	DBPATH :=
endif
endif

# Targets
.PHONY: all clean
.PHONY: database
.PHONY: lint test
.PHONY: pot po check-pot check-po
.PHONY: build install uninstall
.PHONY: launch launch-profile launch-settings

# Default target
all: $(DIST_ZIP)

# Clean
clean:
	rm -rf $(DIST_DIR)

# Dist
$(DIST_DIR):
	@mkdir -p $@

# Database
database: | $(DIST_DIR)
ifeq ($(DBPATH),$(DATABASE))
	@rm -f $(DBPATH)
	@cp -r resources/database $(DIST_DIR)
	cat resources/database/database.sql | sed "s|{DIST_PATH}|$(DIST_PATH)|g" | sqlite3 $(DBPATH)
	cat resources/database/json.sql | sqlite3 $(DBPATH) > $(patsubst %.db,%.json,$(DBPATH))
endif

# Lint
lint:
	pnpm exec eslint src tests --ext .ts
	pnpm exec prettier src tests resources/css --check

lint-fix:
	pnpm exec eslint src tests --ext .ts --fix
	pnpm exec prettier src tests resources/css --write

# Every test run runs contained: in a PID namespace of its own (bubblewrap), so whatever it started ends with it,
# however it ends and whatever session it moved to, and with no file it writes growing past FILE_LIMIT bytes.
# The user's runtime directory is hidden from it, and the session bus with it: a service out here reads a process number
# from in there as one of the host's, so systemd, handed a test's, would move or kill whatever process has it here.
# It signs no commit: the ssh agent a git config may sign through is in that directory.
# A runner that cannot have bubblewrap opts out by name, under the limit still: make test CONTAINED='$(LIMITED)'
FILE_LIMIT ?= 2147483648
LIMITED = prlimit --fsize=$(FILE_LIMIT)
HIDDEN = $(patsubst %,--tmpfs %,$(wildcard /run/user/$(shell id -u))) --setenv DBUS_SESSION_BUS_ADDRESS unix:path=/dev/null
UNSIGNED = --setenv GIT_CONFIG_COUNT 1 --setenv GIT_CONFIG_KEY_0 commit.gpgsign --setenv GIT_CONFIG_VALUE_0 false
CONTAINED = $(LIMITED) bwrap --unshare-pid --die-with-parent --dev-bind / / --proc /proc $(HIDDEN) $(UNSIGNED)

# The files `make test` runs, which a command line can narrow, and the environment cannot.
TESTS = tests/*.test.ts tests/properties/*.test.ts

# tests/history.test.ts reads the compiled database module in dist/
test: $(TSC)
	pnpm exec tsc -p tests
	$(CONTAINED) pnpm exec tsx --test $(TESTS)

shexli: $(DIST_ZIP)
	uv run python -m shexli $< --format json | pnpm tsx ./scripts/shexli/transform-output.ts

# Memory and latency of image previews, in a private headless shell (scripts/memtest/memtest.py --help)
memtest: $(DIST_ZIP)
	$(CONTAINED) scripts/memtest/memtest.py --zip $<

# Memory growth from copying and screen locks, in a private headless shell (scripts/leaktest/leaktest.py --help)
leaktest: $(DIST_ZIP)
	$(CONTAINED) scripts/leaktest/leaktest.py --zip $<

# Copyous through a screen lock, in a private headless shell (scripts/locktest/locktest.py --help)
locktest: $(DIST_ZIP)
	$(CONTAINED) scripts/locktest/locktest.py --zip $<

# Open and scroll latency, in a private headless shell (scripts/perftest/perftest.py --help)
perftest: $(DIST_ZIP)
	$(CONTAINED) scripts/perftest/perftest.py --zip $<

# Localization
resources/po/main.pot: $(SRC)
	find src -name '*.ts' \
	| xargs xgettext \
		--from-code=UTF-8 \
		--copyright-holder="Copyous" \
		--package-name="Copyous" \
		--language="javascript" \
		--sort-by-file \
		--output="$@"

POT := resources/po/main.pot
pot: $(POT)

resources/po/%.po: resources/po/main.pot
	msgmerge --backup=off --update --no-fuzzy-matching --sort-by-file $@ $<

PO := $(wildcard resources/po/*.po)
po: $(PO)

check-pot:
	find src -name '*.ts' \
	| xargs xgettext \
		--from-code=UTF-8 \
		--copyright-holder="Copyous" \
		--package-name="Copyous" \
		--language="javascript" \
		--sort-by-file \
		--output=- \
	| diff -q -I '^"POT-Creation-Date: .*' - resources/po/main.pot

check-po:
	find resources/po -name '*.po' -exec msgcmp --use-untranslated {} resources/po/main.pot \;

# Copy metadata
VERSION ?= $(shell git describe --tags --dirty | sed -E 's/^v//;s/-g([0-9a-f]{7})/+\1/')

$(DIST_DIR)/metadata.json: resources/metadata.json | $(DIST_DIR)
	jq '."version-name" = "$(VERSION)"' $< > $@

# TypeScript
$(DIST_DIR)/extension.js: $(SRC) tsconfig.json | $(DIST_DIR)
ifeq ($(RELEASE),1)
	pnpm exec tsc
	@touch $@
# Remove code blocks commented with /* DEBUG-ONLY */ or lines ending with // DEBUG-ONLY
	find $(@D) -name '*.js' -exec perl -0777 -i -pe 's/^(\s*)\/\* DEBUG-ONLY \*\/(?:.|\n)*?^\1\}|\/\/ DEBUG-ONLY.*\n.*$$//gm' {} \;
# Format code to make it easier for EGO reviewers
	-pnpm exec eslint $(DIST_DIR) --config ./format.eslint.config.js --fix --cache --cache-location=$(DIST_DIR)/.eslintcache
	pnpm exec prettier $(DIST_DIR) --ignore-path= --log-level=warn --write --cache --cache-location=$(DIST_DIR)/.prettiercache
else
	pnpm exec tsc --sourceMap --sourceRoot src
	@touch $@
# Move source maps to subdirectory
	rsync -rv --include '*/' --exclude 'sourcemaps/**' --include '*.js.map' --exclude '*' --prune-empty-dirs --remove-source-files dist/ dist/sourcemaps/
endif

# CSS
# Rule for css/stylesheet-{theme}-{type}.css
define theme_rule
$$(DIST_DIR)/css/stylesheet-$(1)-$(2).css: \
		resources/css/themes/$(1)/$(2).scss resources/css/themes/$(1)/gnome-shell-sass/_*.scss \
		resources/css/themes/default/_*.scss resources/css/themes/default/widgets/_*.scss | $$(DIST_DIR)
	@mkdir -p $$(DIST_DIR)/css
	pnpm exec sass --no-source-map --load-path=resources/css/themes/default --load-path=resources/css/themes/$(1)/gnome-shell-sass --quiet-deps $$<:$$@
	sed -i -re ':a; s%(.*)/\*.*\*/%\1%; ta; /\/\*/ !b; N; ba' $$@ # Remove multiline comments
	sed -i -e '/stage {/,/}/d' -e '/^$$$$/d' $$@
endef

THEME_SCSS := $(filter-out $(wildcard resources/css/themes/*/_*.scss),$(wildcard resources/css/themes/*/*.scss))
THEME_VARIANTS := $(patsubst resources/css/themes/%.scss,%,$(THEME_SCSS))
THEME_CSS := $(foreach pair,$(THEME_VARIANTS),$(DIST_DIR)/css/stylesheet-$(word 1,$(subst /, ,$(pair)))-$(word 2,$(subst /, ,$(pair))).css)
$(foreach pair,$(THEME_VARIANTS),$(eval $(call theme_rule,$(word 1,$(subst /, ,$(pair))),$(word 2,$(subst /, ,$(pair))))))

$(DIST_DIR)/css/template-%.css: \
		resources/css/template.scss scripts/template/postcss.config.cjs \
		resources/css/themes/default/_*.scss resources/css/themes/default/widgets | $(DIST_DIR)
	@mkdir -p $(DIST_DIR)/css
	VARIANT=$* pnpm exec postcss $< --config scripts/template | pnpm exec sass --no-source-map --stdin $@

CSS := $(THEME_CSS) $(DIST_DIR)/css/template-dark.css $(DIST_DIR)/css/template-light.css

# Schemas
SCHEMAS := $(patsubst resources/schemas/%.gschema.xml,$(DIST_DIR)/schemas/%.gschema.xml,$(wildcard resources/schemas/*.gschema.xml))
ifneq ($(DEBUG_SCHEMA),)
DEBUG_SCHEMAS := $(patsubst %.gschema.xml,%.debug.gschema.xml,$(SCHEMAS))
endif

$(SCHEMAS): $(DIST_DIR)/schemas/%.gschema.xml: resources/schemas/%.gschema.xml | $(DIST_DIR)
	glib-compile-schemas --strict --dry-run $(<D)
	@mkdir -p $(@D)
	cp $< $@

$(DEBUG_SCHEMAS): $(DIST_DIR)/schemas/%.debug.gschema.xml: resources/schemas/%.gschema.xml | $(DIST_DIR)
	$(eval ESCAPED := $(subst .,\., $*))
	$(eval SLASHED := $(subst .,\/, $*))
	@sed -e 's/$(ESCAPED)/$(ESCAPED).debug/g' -e 's/$(SLASHED)/$(SLASHED)\/debug/g' $< > $@

# Resources
$(DIST_DIR)/resources.gresource: resources/resources.gresource.xml resources/css/prefs.css | $(DIST_DIR)
	glib-compile-resources --target=$@ --sourcedir=resources $<

$(DIST_DIR)/theme.gresource: resources/theme.gresource.xml $(CSS) | $(DIST_DIR)
	glib-compile-resources --target=$@ --sourcedir=$(@D) $<

RESOURCES := $(DIST_DIR)/resources.gresource $(DIST_DIR)/theme.gresource

# Build all
$(DIST_ZIP): $(DIST_DIR)/metadata.json $(TSC) $(CSS) $(SCHEMAS) $(DEBUG_SCHEMAS) $(RESOURCES) | $(DIST_DIR)
	gnome-extensions pack $(DIST_DIR) -o $(@D) \
		--force \
		--podir=$(PO_PATH) \
		--extra-source="lib" \
		--extra-source="thirdparty" \
		--extra-source=$(ICONS_PATH) \
		--extra-source="resources.gresource" \
		--extra-source="theme.gresource"
	@mv $(DIST_DIR)/$(UUID).shell-extension.zip $@

build: $(DIST_ZIP)

# Install
INSTALL_TARGET := $(or $(shell gnome-extensions info $(UUID) 2>/dev/null | awk -F': ' '/Path:/ {print $$2}'), install-new)
ifeq ($(INSTALL_TARGET),)
.PHONY = install-new
INSTALL_TARGET := install-new
endif

$(INSTALL_TARGET): $(DIST_ZIP)
	gnome-extensions install --force $<

install: $(INSTALL_TARGET)

uninstall:
	gnome-extensions uninstall $(UUID)

# Launch
HAS_DEVKIT := $(shell gnome-shell --help | grep -q -- --devkit && echo 1)
MUTTER_DEVKIT := $(wildcard $(or $(shell command -V mutter-devkit 2>/dev/null), /usr/libexec/mutter-devkit))

export MUTTER_DEBUG_DUMMY_MODE_SPECS=$(RESOLUTION)
export CLUTTER_TEXT_DIRECTION=$(TEXT_DIRECTION)
export DEBUG_COPYOUS_SCHEMA=$(DEBUG_SCHEMA)
export DEBUG_COPYOUS_DBPATH=$(DBPATH)
export DEBUG_COPYOUS_GDA_VERSION=$(GDA_VERSION)
export DEBUG_COPYOUS_ACTIONS=$(ACTIONS)

launch: install database
# Check for mutter-devkit
	$(if $(HAS_DEVKIT), $(if $(MUTTER_DEVKIT),,$(error mutter-devkit is not installed)))
# Load dconf settings
	@dconf reset -f /org/gnome/shell/extensions/$(NAME)/debug/
	@$(if $(filter-out default,$(DEBUG_SCHEMA)), cat $(DEBUG_SCHEMA) | dconf load /org/gnome/shell/extensions/$(NAME)/debug/)
# Run shell
	dbus-run-session -- gnome-shell $(if $(HAS_DEVKIT),--devkit,--nested) --wayland

# Open settings and show logs and dconf watch output while settings are open
launch-settings: install
	gnome-extensions prefs $(UUID)
	@journalctl -f --since "5 seconds ago" /usr/bin/gjs /usr/bin/gnome-shell + PRIORITY=0 PRIORITY=1 PRIORITY=2 PRIORITY=3 & JOURNAL_PID=$$!; \
	dconf watch /org/gnome/shell/extensions/$(NAME)/ & DCONF_PID=$$!; \
	PID=$$(pgrep -f "^/usr/bin/gjs -m /usr/share/gnome-shell/org.gnome.Shell.Extensions$$"); \
	trap 'kill $$JOURNAL_PID; kill $$DCONF_PID; kill $$PID; exit 0' TERM INT; \
    while kill -0 $$PID 2> /dev/null; do sleep .5; done; \
	kill $$JOURNAL_PID; kill $$DCONF_PID;
