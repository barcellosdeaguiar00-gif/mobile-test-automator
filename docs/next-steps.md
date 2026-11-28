# Próximos passos

Pendências conhecidas do desenvolvimento do orquestrador. Atualize/remova itens conforme forem resolvidos.

## Concluídos recentemente (2026-11-28)
- ~~`src/preflight.ts`~~ — implementado com suporte a modo `api` (chamada direta ao backend real com interpolação `${ENV_VAR}`, extração via `tokenPath`, injeção por `-e` no Maestro e/ou deep link Android/iOS com `--platform` cross-platform) e modo `ui` (execução única do flow real de login antes do Hoverfly iniciar), integrado ao `run()` em `src/cli.ts`.
- ~~Helpers de dispositivo (`src/device.ts`) e confiança de CA via `adb push` / `simctl keychain`~~ — implementados com CLI `device trust-cert`, `device proxy-set` e `device proxy-clear`, quoting POSIX no `adb shell` e configuração automática do proxy Android após o pre-flight (`--android-proxy` / `hoverfly.androidProxy`).
- ~~Workflow reutilizável do GitHub Actions (Camada 3)~~ — criado `.github/workflows/mobile-e2e.yml` (jobs paralelos `ubuntu-latest` Android + `macos-15` iOS + agregação JUnit, hardened com `env:` bindings) e `.github/workflows/ci.yml`.
- ~~Camada de IA (`src/ai/provider.ts`, `src/ai/generate.ts`, `src/ai/triage.ts`)~~ — implementada com abstração multimodal agnóstica de provider (`anthropic` e `openai` via `fetch` nativo, zero dependências novas), comando offline `mobile-test-automator generate` (validação estrutural de Maestro YAML + loop de reparo) e comando assíncrono pós-falha `mobile-test-automator triage` (coleta limitada de `--debug-output`, saída JSON validada por Zod, relatório Markdown/JSON, redação de segredos e leitura estritamente read-only dos flows).
- ~~Upgrade do `zod` v3→v4~~ — migrado para `zod@^4.6.7`, zerando vulnerabilidades (`npm audit`: 0 vulnerabilities).
- ~~Empacotamento standalone da GitHub Action~~ — `npm run build` gera `dist/action-entry.cjs` via `esbuild` (sem warnings, testado em isolamento sem `node_modules/` em `src/action-bundle.test.ts`), referenciado em `action.yml`.

## Pendências abertas
1. **Teste de integração com binários reais (Maestro + Hoverfly + emulador/simulador).** Toda a suíte atual (77 testes) valida contratos, orquestração e bundle com fakes/stubs determinísticos. Falta o primeiro smoke test ponta-a-ponta exercitando binários reais (localmente ou em um runner do GitHub Actions contra um app de exemplo mínimo).
2. **Publicação e versionamento (release pipeline).** Falta criar um workflow de release que publique o pacote no npm e gere a tag da Action (ex.: `v0.1.0` / `v1`) incluindo `dist/action-entry.cjs` na ref da tag (já que `dist/` permanece no `.gitignore` da `main`).
3. **Integração opcional de `triage` pós-falha no workflow reutilizável.** Avaliar adicionar um step opcional (`if: failure()`) em `.github/workflows/mobile-e2e.yml` que invoca `mobile-test-automator triage` sobre os artefatos de `--debug-output` e publica o resumo em `$GITHUB_STEP_SUMMARY`.
