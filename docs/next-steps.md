# Próximos passos

Pendências conhecidas do desenvolvimento do orquestrador. Atualize/remova itens conforme forem resolvidos.

## Concluídos recentemente (2026-11-28)
- ~~`src/preflight.ts`~~ — implementado com suporte a modo `api` (chamada direta ao backend real com interpolação `${ENV_VAR}`, extração via `tokenPath`, injeção por `-e` no Maestro e/ou deep link Android/iOS) e modo `ui` (execução única do flow real de login antes do Hoverfly iniciar), integrado ao `run()` em `src/cli.ts`.
- ~~Helpers de dispositivo (`src/device.ts`) e confiança de CA via `adb push` / `simctl keychain`~~ — implementados com CLI `device trust-cert`, `device proxy-set` e `device proxy-clear`, além de configuração automática do proxy Android após o pre-flight (`--android-proxy` / `hoverfly.androidProxy`).
- ~~Workflow reutilizável do GitHub Actions (Camada 3)~~ — criado `.github/workflows/mobile-e2e.yml` (jobs paralelos `ubuntu-latest` Android + `macos-15` iOS + agregação JUnit) e `.github/workflows/ci.yml` para build/test deste repo.

## Pendências abertas
1. **Camada de IA (`generate` e `triage`) ainda não implementada.** Próxima grande frente funcional descrita em `docs/research/ai-layer.md`:
   - `mobile-test-automator generate`: geração offline de YAML Maestro a partir de screenshot + árvore de acessibilidade + user story (interface agnóstica de provider, Claude como implementação de referência).
   - `mobile-test-automator triage`: análise pós-falha assíncrona sobre o `--debug-output` do Maestro para classificar seletor quebrado vs. regressão real.
2. **Empacotamento da GitHub Action (`dist/action-entry.js`).** Hoje `dist/` e `node_modules/` estão no `.gitignore` e o build usa só `tsc`. Antes de publicar uma tag (`uses: ...@v1`), é preciso empacotar `dist/action-entry.js` com suas dependências (ex.: `esbuild` ou `@vercel/ncc`) no artefato da release/tag.
3. **`zod` tem uma vulnerabilidade high aberta na v3** (exaustão de memória validando coleções com constraints muito grandes), corrigível com bump v3→v4. O schema em `src/config.ts` já foi preparado usando `z.record(key, value)` (compatível com v4), faltando apenas atualizar a dependência e validar `npm audit` + testes.
4. **Nenhum binário real (Maestro/Hoverfly) foi exercitado de verdade.** Tudo foi verificado via `tsc` + `node --test` com fakes/stubs. Falta o primeiro teste de integração contra os binários reais (local ou num runner do GitHub Actions).
5. **Publicação e versionamento.** Ainda falta a primeira tag de versão da Action e/ou publish real do CLI no npm.
