# Status da integração nos repos consumidores (MyMovieList e MyMovieList-iOS)

Atualizado em 2026-12-27. Handoff para quem continuar (pessoa ou agente).

**Bloqueio atual:** a `v0.2.0` ainda precisa ser publicada (item 0 de [`next-steps.md`](./next-steps.md)). A `v1` anterior a ela não funciona.

Nenhum dos dois repos tem ainda um workflow chamando o `mobile-test-automator`.

## `MyMovieList-iOS` (Swift nativo): push direto, sem PR

- Branch principal: `master`. Push direto autorizado pelo dono.
- App `com.barcellosdeaguiar.MyMovieList`. Home e abas passaram localmente, inclusive com `--ios-proxy` e mock do Hoverfly no lugar da TMDB.
- Flows prontos em `.maestro/`. O secret `TMDB_API_KEY` já está configurado.

Próximos passos:

1. Criar uma simulação Hoverfly para as rotas da TMDB, para o teste não depender da API real.
2. Criar `.github/workflows/mobile-e2e.yml`: um job gera o `.app` para o Simulator e outro chama o workflow reutilizável (`@v1`) com `run-android: false`, `trust-hoverfly-ca: true`, `simulation-path` e, se não houver runner arm64, `ios-runner: macos-15-intel`.
3. Conferir a execução no GitHub.

## `MyMovieList` (KMP, Android + iOS): abrir PR, não fazer merge

Esta conta só tem leitura; o dono faz o merge por outra conta. Os flows `.maestro/` existem apenas em commits locais da branch `app/kmp-migration`, ainda não enviados.

Bugs do app e dos flows (não da ferramenta):

1. **Android, `tab_navigation.yaml`:** toca em `y=97%`, que na API 36 cai na barra de gestos (a barra do app fica em ~93%). O melhor é adicionar `Modifier.testTag(...)` em `BottomNavigation.kt` e usar `id:`.
2. **Android, `home_loads_popular_movies.yaml`:** o `timeout: 15000` é curto para o cold start do `app-debug.apk` (~18 s). Usar 25000 ou mais.
3. **iOS (`iosApp`), crash real (SIGABRT) ao trocar de aba:** vem do `PlistSanityCheck` do Compose Multiplatform, que normalmente aponta uma chave ausente ou errada no `Info.plist`.

Próximos passos:

1. Corrigir os três bugs em uma branch nova.
2. Adicionar o workflow, como no repo iOS, com os dois jobs de build.
3. Rodar localmente antes de enviar e abrir o PR, **sem mergear**.

A tabela completa de inputs está em [`adoption-guide.md`](./adoption-guide.md).
