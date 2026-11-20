# Próximos passos

Pendências conhecidas após o scaffold inicial do orquestrador (2026-11-20, `5915eca`). Atualize/remova itens conforme forem resolvidos.

1. **`src/preflight.ts` ainda não existe.** O `run()` do CLI carrega o config e já liga/desliga o Hoverfly, mas nunca captura/injeta uma sessão real para `preflight.login` (modo `api` ou `ui`) — é a maior lacuna funcional: o mecanismo central que toda a arquitetura de pre-flight existe para fazer ainda é um no-op.
2. **`zod` tem uma vulnerabilidade high aberta** (exaustão de memória validando coleções com constraints muito grandes), corrigível só com um bump breaking v3→v4. Deixado de lado de propósito — avaliar com calma se a API de discriminated union usada em `config.ts` mudou na v4 antes de atualizar.
3. **Falta o workflow de exemplo do GitHub Actions** ("Camada 3" descrita em `docs/research/github-actions-pipeline.md`): jobs paralelos Android/iOS chamando a Action. Hoje só existe o wrapper fino (`action.yml` + `src/action-entry.ts`).
4. **Nenhum binário real (Maestro/Hoverfly) foi exercitado de verdade.** Tudo foi verificado via `tsc --noEmit` + `node --test` com fakes/stubs no lugar de `maestro`/`hoverfly`. Falta o primeiro teste de integração contra os binários reais (local ou num runner do GitHub Actions).
5. **O detalhe de confiança de certificado via `adb push` para `/system/etc/security/cacerts/`** (alternativa mais compatível ao `network_security_config` debug-overrides, mencionada em `docs/research/service-virtualization.md`) está documentado em `docs/app-requirements.md`, mas não foi transformado em script/step de CI.
6. **Nada foi publicado/versionado ainda.** A Action é referenciada nos docs como `uses: ...` e o CLI como instalável via npm, mas isso ainda é aspiracional — falta uma tag de versão ou publish real no npm.
