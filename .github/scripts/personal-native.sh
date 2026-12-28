#!/usr/bin/env bash
# The merge commit's first parent is the PR base. Count both sides of a rename.
set -euo pipefail

files="$(git -c core.quotePath=false diff --no-renames --name-only HEAD^1 HEAD)"
ios_simulator=false
macos_setup=false
while IFS= read -r file; do
  case "$file" in
    *.md | apps/mobile/modules/*/android/* | apps/mobile/plugins/with-android-* | apps/mobile/plugins/*.test.js) ;;
    packages/ui-tokens/assets/Rakazo.icon/*)
      ios_simulator=true
      macos_setup=true ;;
    apps/mobile/app.json | apps/mobile/app.config.ts | apps/mobile/eas.json | apps/mobile/package.json | \
      apps/mobile/plugins/* | apps/mobile/modules/* | apps/mobile/native/* | apps/mobile/ios-*/* | \
      apps/mobile/locales/* | apps/mobile/assets/app-icons/* | apps/mobile/assets/splash-icon.png)
      ios_simulator=true ;;
    apps/desktop/e2e/setup.spec.ts | apps/desktop/package.json | apps/desktop/assets/* | \
      packages/ui-tokens/assets/* | apps/desktop/scripts/copy-static.mjs | \
      apps/desktop/src/setup-renderer/* | apps/desktop/src/main/setup/* | \
      apps/desktop/src/preload/setup* | apps/desktop/src/main/windows/window-options.ts)
      macos_setup=true ;;
  esac
done <<<"$files"
echo "ios_simulator=$ios_simulator"
echo "macos_setup=$macos_setup"
