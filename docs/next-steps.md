# Próximos passos

Pendências conhecidas do desenvolvimento do orquestrador. Atualize/remova itens conforme forem resolvidos.

## Concluídos recentemente (2026-11-28)
- ~~`src/preflight.ts`~~ — implementado com suporte a modo `api` (chamada direta ao backend real com interpolação `${ENV_VAR}`, extração via `tokenPath`, injeção por `-e` no Maestro e/ou deep link Android/iOS com `--platform` cross-platform) e modo `ui` (execução única do flow real de login antes do Hoverfly iniciar), integrado ao `run()` em `src/cli.ts`.
- ~~Helpers de dispositivo (`src/device.ts`) e confiança de CA via `adb push` / `simctl keychain`~~ — implementados com CLI `device trust-cert`, `device proxy-set` e `device proxy-clear`, quoting POSIX no `adb shell` e configuração automática do proxy Android após o pre-flight (`--android-proxy` / `hoverfly.androidProxy`).
- ~~Workflow reutilizável do GitHub Actions (Camada 3)~~ — criado `.github/workflows/mobile-e2e.yml` (jobs paralelos `ubuntu-latest` Android + `macos-15` iOS + agregação JUnit, hardened com `env:` bindings) e `.github/workflows/ci.yml`.
- ~~Camada de IA (`src/ai/provider.ts`, `src/ai/generate.ts`, `src/ai/triage.ts`)~~ — implementada com abstração multimodal agnóstica de provider (`anthropic` e `openai` via `fetch` nativo, zero dependências novas), comando offline `mobile-test-automator generate` (validação estrutural de Maestro YAML + loop de reparo) e comando assíncrono pós-falha `mobile-test-automator triage` (coleta limitada de `--debug-output`, saída JSON validada por Zod, relatório Markdown/JSON, redação de segredos e leitura estritamente read-only dos flows).

## Pendências abertas
1. **Empacotamento da GitHub Action (`dist/action-entry.js`).** Hoje `dist/` e `node_modules/` estão no `.gitignore` e o build usa só `tsc`. Antes de publicar uma tag (`uses: ...@v1`), é preciso empacotar `action-entry` com suas dependências (ex.: `esbuild`) no artefato da release/tag.
2. **`zod` tem uma vulnerabilidade high aberta na v3** (exaustão de memória validando coleções com constraints muito grandes), corrigível com bump v3→v4. O schema em `src/config.ts` já usa `z.record(key, value)` compatível com v4 — falta atualizar a dependência e validar `npm audit` + testes.
3. **Nenhum binário real (Maestro/Hoverfly) foi exercitado de verdade.** Tudo foi verificado via `tsc` + `node --test` com fakes/stubs. Falta o primeiro teste de integração contra os binários reais (local ou num runner do GitHub Actions).
4. **Publicação e versionamento.** Ainda falta a primeira tag de versão da Action e/ou publish real do CLI no npm.
