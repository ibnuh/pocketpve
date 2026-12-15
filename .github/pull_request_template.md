## What and why

<!-- What does this change, and why? Link the issue it addresses (Fixes #123). -->

## How it was tested

<!-- Proxmox VE version, phone or browser, light and dark. Screenshots for UI changes, made with mocked data. -->

## Checklist

- [ ] `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm build:demo` pass
- [ ] `shellcheck install.sh scripts/pve-setup.sh scripts/pve-install.sh` passes (if a shell script changed)
- [ ] Server changes respect `READ_ONLY`, `PROTECTED_VMIDS` and the CSRF and origin checks, and have tests
- [ ] Docs updated (`README.md`, `docs/install.md`, `docs/app-api.md`, `.env.example`) where behaviour or settings changed
- [ ] A line under "Unreleased" in `CHANGELOG.md` for user-visible changes
- [ ] No secrets, real host names, IP addresses or guest names in code, fixtures or screenshots
