# Sourced by the E2E steps. Exports each KEY=VALUE line of the `e2e-env` secret.
# GitHub masks the secret as whole lines, so each value is masked on its own here.
while IFS= read -r line; do
  line="${line%$'\r'}"
  [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.+)$ ]] || continue
  echo "::add-mask::${BASH_REMATCH[2]//%/%25}"
  export "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"
done <<< "${E2E_ENV:-}"
unset E2E_ENV
