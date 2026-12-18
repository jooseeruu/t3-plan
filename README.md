<div align="center">

# t3-plan

**Modo `/plan` permanente, nativo e inmune a actualizaciones para Claude Code y OpenCode en T3 Code — con sandbox de solo lectura a nivel de kernel.**

[![Licencia: MIT](https://img.shields.io/badge/licencia-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](package.json)
[![Cero dependencias](https://img.shields.io/badge/dependencias-0-brightgreen.svg)](package.json)
[![Plataforma](https://img.shields.io/badge/plataforma-Linux%20%7C%20macOS%20%28exp.%29-informational.svg)](#auditoría-técnica-y-configuración)
[![Proveedores](https://img.shields.io/badge/proveedores-Claude%20Code%20%2B%20OpenCode-6f42c1.svg)](#por-qué-existe-t3-plan)

</div>

---

### Contenido

- [¿Por qué existe t3-plan?](#por-qué-existe-t3-plan)
- [Instalación rápida](#instalación-rápida)
- [Comandos disponibles](#comandos-disponibles)
- [Ejemplos de uso real paso a paso](#ejemplos-de-uso-real-paso-a-paso)
- [Defensa en dos capas](#defensa-en-dos-capas)
- [Auditoría técnica y configuración](#auditoría-técnica-y-configuración)
- [Actualizar y desinstalar](#actualizar-y-desinstalar)
- [Contribuciones y feedback](#contribuciones-y-feedback)
- [Licencia](#licencia)

---

## ¿Por qué existe t3-plan?

Si usas **T3 Code** a diario, te habrás topado con esto enseguida:

- En **Claude Code**, el `/plan` integrado desaparece dentro de T3 Code (exige `requires: { ink: true }`).
- En **OpenCode**, `/plan` ni siquiera existe como comando de barra salvo que lo registre un plugin o una configuración de usuario.
- Y si se te ocurre parchear binarios o editar ficheros internos, a la siguiente actualización de T3 Code, Claude u OpenCode es probable que tu parche ya no funcione.

**`t3-plan` resuelve eso de raíz y para siempre.** Solo usa configuración nativa de usuario (enlaces simbólicos + hooks idempotentes de Claude + plugin V2 de OpenCode), sin tocar ni un solo binario.

Pero lo más importante es que **no fuerza a los dos proveedores a encajar en el mismo esquema**: Claude Code y OpenCode planifican de formas distintas, y `t3-plan` respeta al 100 % el flujo nativo de cada uno.

```mermaid
flowchart LR
    U["/plan tarea en T3 Code"] --> P{"Proveedor"}

    subgraph Claude["Claude Code (flujo nativo)"]
        direction TB
        C1["Hook activa bloqueo de sesión"] --> C2["EnterPlanMode + exploración solo lectura"]
        C2 --> C3["Escribe plan en ~/.claude/plans/slug.md"]
        C3 --> C4["ExitPlanMode -> tarjeta Implement Plan"]
        C4 --> C5["Salida: botón Implement Plan o /plan off"]
    end

    subgraph OpenCode["OpenCode (flujo nativo)"]
        direction TB
        O1["Plugin V2 guarda el agente previo"] --> O2["switchAgent al agente nativo plan"]
        O2 --> O3["Debate en el chat (~/.opencode/plan solo si lo pides)"]
        O3 --> O4["Salida: /plan off restaura el agente previo"]
    end

    P --> C1
    P --> O1
```

| Aspecto | Claude Code (`claude/`) | OpenCode (`opencode/`) |
| :--- | :--- | :--- |
| **Integración** | `~/.claude/commands/plan.md` + hook `plan-guard.mjs` | Plugin de servidor V2 (`~/.config/opencode/plugins/t3-plan.js`) |
| **Flujo de planificación** | `EnterPlanMode` → exploración en solo lectura → `~/.claude/plans/<slug>.md` → `ExitPlanMode` | Cambia de forma nativa al agente integrado `plan` (`switchAgent`) → conversación en el chat |
| **Fichero de plan** | Siempre escribe en `~/.claude/plans/*.md` y muestra la tarjeta nativa de T3 Code | Planifica en el chat por defecto; solo escribe en `~/.opencode/plan/*` si se lo pides |
| **Bloqueo multiturno** | Hooks `UserPromptSubmit` + `PreToolUse` + `PermissionRequest` activos **solo** en sesiones con `/plan` | `permission.hook("evaluate")` + `tool.hook("execute.before")` en sesiones `plan` y sus subagentes |
| **Sandbox de kernel** | `PreToolUse` envuelve los comandos no triviales en el lanzador; en hilos `full-access`, `PermissionRequest` evita tarjetas redundantes para lo ya aislado | `shell.hook("create.before")` redirige por sesión mediante un *shim* sin tocar el texto del comando |
| **Cómo salir** | `/plan off [instrucciones]`, `/plan exit [instrucciones]` o el botón **Implement Plan** | `/plan off [instrucciones]` o `/plan exit [instrucciones]` (vuelve a `build` o al agente anterior) |

---

## Instalación rápida

### Requisitos

- **Node.js ≥ 20** (cero paquetes de npm: todo corre con módulos nativos).
- **`claude`** y/o **`opencode`** instalados.
- **Para el sandbox de kernel en Linux:** [`bubblewrap`](https://github.com/containers/bubblewrap) (`bwrap`, recomendado) y/o un compilador de C (`cc`/`gcc`) para compilar automáticamente el *fallback* de Landlock.

```bash
# Instala bubblewrap en Linux (opcional pero muy recomendable)
sudo dnf install bubblewrap       # Fedora / RHEL
sudo apt install bubblewrap       # Debian / Ubuntu
sudo pacman -S bubblewrap         # Arch
```

### Instalar en 3 comandos

Clona el repositorio en una ruta fija (por ejemplo `~/t3-plan` o `~/.local/share/t3-plan`; el instalador crea enlaces simbólicos hacia ese directorio) y ejecuta `install.sh`:

```bash
git clone https://github.com/jooseeruu/t3-plan.git ~/t3-plan
cd ~/t3-plan
./scripts/install.sh --all
```

> [!TIP]
> ¿Prefieres ver qué tocaría antes de aplicar nada, o instalar solo un proveedor?
> ```bash
> ./scripts/install.sh --all --dry-run   # Simula sin tocar nada
> ./scripts/install.sh --claude          # Solo Claude Code
> ./scripts/install.sh --opencode        # Solo OpenCode
> ```

### Comprueba que todo ha quedado fino

Lanza el diagnóstico integrado. Hace pruebas reales contra el kernel (intenta escribir desde un script dentro del sandbox, verifica que el directorio del plan sí es escribible y comprueba tanto los hooks de Claude como que OpenCode exponga `/plan`):

```bash
./scripts/doctor.sh
```

Salida típica cuando todo está listo:

```text
[PASS] Node.js v24.22.3

== Kernel read-only sandbox (Layer 2) ==
[PASS] Sandbox launcher present: /home/tu-usuario/t3-plan/scripts/plan-sandbox-exec.mjs
[PASS] Sandbox policy: mode=auto backend=auto net=allow pid=isolate
[PASS] Kernel sandbox backend available: bwrap
       - bwrap: ok
[PASS] Landlock fallback helper ready (kernel ABI 11): /home/tu-usuario/.cache/t3-plan/bin/t3-plan-landlock
[PASS] Live probe: indirect write through a script blocked by the kernel
[PASS] Live probe: plan directory stays writable
[PASS] Live probe: sandbox /tmp is writable and ephemeral
[PASS] Claude CLI: 2.1.x (Claude Code)
[PASS] Claude slash command symlink: ~/.claude/commands/plan.md -> ~/t3-plan/claude/commands/plan.md
[PASS] Claude hook script is executable: ~/t3-plan/claude/hooks/plan-guard.mjs
[PASS] Claude settings.json is valid JSON
[PASS] Claude settings.json contains UserPromptSubmit, PreToolUse, PermissionRequest, and SessionEnd hooks
[PASS] Existing SessionStart hook preserved in settings.json
[PASS] Claude hook wraps Plan-mode Bash in the sandbox launcher (passthrough permissions)
[PASS] OpenCode CLI: opencode v2.x
[PASS] OpenCode plugin symlink: ~/.config/opencode/plugins/t3-plan.js -> ~/t3-plan/opencode/plugins/t3-plan.js
[PASS] OpenCode server exposes /plan in command.list
[PASS] OpenCode shell shim directory writable: ~/.cache/t3-plan/opencode-shells
[PASS] No recent t3-plan errors in OpenCode log

All checks passed.
```

Si solo quieres inspeccionar qué backends de sandbox detecta tu equipo:

```bash
node scripts/plan-sandbox-exec.mjs --probe
```

```text
platform: linux
policy: mode=auto backend=auto net=allow pid=isolate
selected backend: bwrap
  bwrap: ok
landlock helper: ABI 11 (/home/tu-usuario/.cache/t3-plan/bin/t3-plan-landlock)
masked daemon sockets: (none present)
```

---

## Comandos disponibles

El mismo conjunto de comandos funciona igual en Claude Code y en OpenCode:

| Comando | Qué hace |
| :--- | :--- |
| `/plan` | Activa el modo Plan usando el contexto actual de la conversación. |
| `/plan <tarea>` | Entra en modo Plan para diseñar `<tarea>` siguiendo el flujo nativo del proveedor. |
| `/plan status` | Muestra si el modo Plan está activo, el directorio de planes y el estado del sandbox de kernel. |
| `/plan off` *(o `/plan exit`)* | Sale del modo Plan y espera tus próximas instrucciones sin tocar nada aún. |
| `/plan off <instrucciones>` *(o `/plan exit <instrucciones>`)* | Sale del modo Plan y ejecuta directamente `<instrucciones>`. |

> [!NOTE]
> En **Claude Code dentro de T3 Code**, pulsar el botón **Implement Plan** en la tarjeta nativa de plan propuesto (`PLEASE IMPLEMENT THIS PLAN:`) desactiva automáticamente el bloqueo de `/plan` y pasa a implementar sin que tengas que escribir `/plan off`.

---

## Ejemplos de uso real paso a paso

### Flujo real en Claude Code

1. **Arrancas la planificación en tu hilo de T3 Code** (aunque el hilo esté en modo `full-access`):
   ```text
   /plan rediseñar la pantalla de ajustes para unificar los estilos de controles y errores
   ```
   El hook `UserPromptSubmit` marca la sesión como bloqueada en solo lectura y le indica a Claude que entre en `EnterPlanMode`.
2. **Exploración sin fricción y sin sorpresas:**
   - Comandos de solo lectura (`ls`, `grep -n "budget\|Tag =>" ...`, `rg`, `sed -n '40,80p'`, `git log`, `find` sin `-exec`) corren de forma nativa en Claude sin freírte a tarjetas de permiso.
   - Si Claude intenta editar un fichero del repositorio o lanzar un `rm`, `sed -i` o `git push`, la Capa 1 lo frena en seco.
   - Si ejecuta un script, `python3`, `make` o un test runner durante la exploración, la Capa 2 lo mete en el sandbox de kernel en solo lectura: si intenta tocar un fichero del repo, el kernel le devuelve `Read-only file system`. En hilos `full-access` (sin reglas `deny`/`ask`), tanto estos comandos ya aislados como `WebSearch`/`WebFetch` y lecturas bajo `~/` se aprueban al vuelo sin pedir confirmación.
3. **¿Quieres revisar cómo está el bloqueo en mitad del hilo?**
   ```text
   /plan status
   ```
   Claude te devuelve un resumen breve sin tocar ficheros ni cambiar de modo:
   > Modo Plan **activo** en esta sesión de Claude. Directorio de planes: `~/.claude/plans`. Sandbox de kernel: `mode=auto, backend=bwrap, network=allow, pid=isolate` (backend activo: `bwrap`).
4. **Refinas el plan en varios turnos** (el bloqueo se mantiene aunque T3 Code reinicie `permissionMode` entre turnos). Claude escribe o actualiza su plan en `~/.claude/plans/<slug>.md` y llama a `ExitPlanMode`, haciendo que T3 Code muestre la tarjeta nativa del plan.
5. **Cuando te convence**, pulsas **Implement Plan** (o escribes `/plan off empieza por la fase 1`). El bloqueo desaparece al instante y Claude vuelve a trabajar con normalidad.

### Flujo real en OpenCode

1. **Entras en modo Plan desde cualquier hilo** (estés en `build` o en cualquier agente personalizado):
   ```text
   /plan evaluar cómo migrar las colas de trabajos sin perder compatibilidad hacia atrás
   ```
   El plugin guarda tu agente actual (por ejemplo, `build`), cambia la sesión al agente nativo `plan` de OpenCode y registra esa sesión en el router del sandbox.
2. **Planificación nativa en el chat, incluso con varios hilos a la vez:**
   - OpenCode analiza el proyecto y debate el diseño contigo directamente en el chat (solo crea un fichero en `~/.opencode/plan/` si se lo pides).
   - Incluso si tu hilo está en modo `full-access` o lanza subagentes de investigación, cualquier escritura fuera de `~/.opencode/plan/` queda bloqueada y todos los comandos de shell de esa sesión corren dentro del sandbox de kernel.
   - Si tienes **otro hilo en `build` abierto al mismo tiempo**, ese otro hilo sigue ejecutando su shell normal sin sandbox y sin interferencias.
3. **Consultas el estado si quieres comprobar el agente de retorno:**
   ```text
   /plan status
   ```
   > Modo Plan **activo** (agente actual: `plan`, agente de retorno guardado: `build`, directorio de planes: `~/.opencode/plan`). Sandbox de kernel: `mode=auto, backend=bwrap, network=allow, pid=isolate`; backend activo: `bwrap`.
4. **Sales y ejecutas en un solo paso:**
   ```text
   /plan off implementa el paso 1 y añade tests unitarios
   ```
   El plugin te devuelve automáticamente al agente `build`, quita la sesión del sandbox y entrega tus instrucciones.

---

## Defensa en dos capas

Un filtro puramente estático de comandos sirve para frenar un `rm` o un `sed -i`, pero no puede saber qué hace `./scripts/check.sh` o un `make` por debajo. Por eso, mientras `/plan` está activo, los comandos de shell pasan por **dos capas independientes**:

```mermaid
flowchart TD
    CMD["Comando de shell durante /plan"] --> L1{"Capa 1: shell-guard.mjs (análisis estático)"}
    L1 -->|"Mutación directa: rm, sed -i, git push, redirección..."| DENY["Bloqueado al instante con motivo claro"]
    L1 -->|"Pasa Capa 1"| RO{"¿Utilidad de solo lectura en Claude? (ls, grep, rg, git log, sed -n...)"}
    RO -->|"Sí (Claude Code)"| NATIVE["Ejecución nativa en Claude (sin tarjetas de permiso extra)"]
    RO -->|"No (scripts, make, python, tests) o cualquier shell en OpenCode"| L2["Capa 2: plan-sandbox-exec.mjs (sandbox de kernel)"]
    L2 --> KERNEL["bwrap (Linux) / Landlock (fallback Linux) / Seatbelt (macOS)"]
    KERNEL --> ISO["FS host solo lectura + /tmp efímero + plan escribible + sockets Docker/Podman bloqueados"]
    ISO -->|"Intento de escritura indirecta"| EROFS["El kernel devuelve EROFS / EACCES"]
    ISO -->|"Lectura o escritura en el directorio del plan"| OK["Salida normal del comando"]
```

1. **Capa 1 — Guardia estática** ([`shared/shell-guard.mjs`](shared/shell-guard.mjs)): rechaza al instante y con un mensaje legible las mutaciones obvias (`rm`, `mv`, `cp`, `sed -i`, redirecciones fuera del directorio del plan, subcomandos mutantes de `git`/`npm`/`pip`/`cargo`/`gh`, escrituras en línea de `python -c`/`node -e`, y acciones remotas como `git push` o `gh pr create` que un sandbox de ficheros por sí solo no para).
2. **Capa 2 — Sandbox de solo lectura en el kernel** ([`shared/sandbox.mjs`](shared/sandbox.mjs), [`scripts/plan-sandbox-exec.mjs`](scripts/plan-sandbox-exec.mjs)): todo lo demás se ejecuta dentro de un entorno aislado por el propio sistema operativo, de modo que cualquier escritura **indirecta** (scripts, Makefiles, runners de tests, binarios compilados u ofuscaciones) revienta con `EROFS` / `EACCES` sin rozar tu repositorio.

> [!IMPORTANT]
> **Qué garantiza el sandbox por dentro:**
> - Todo el sistema de ficheros del host queda en **solo lectura**, incluidos montajes separados (`/home`, `/mnt/*`, `/run/user/$UID`…).
> - Solo se puede escribir en el directorio de planes del proveedor (`~/.claude/plans` o `~/.opencode/plan`, cuando existe) y en un `/tmp` **efímero** (`TMPDIR=/tmp`) que se destruye al terminar el comando.
> - El contenido real de `/tmp` del host queda oculto (salvo tu directorio de trabajo si está bajo `/tmp`, reexpuesto en solo lectura, y el directorio del plan).
> - Los sockets Unix de motores de contenedores (**Docker, Podman, containerd, BuildKit, CRI-O** y cualquier socket en `DOCKER_HOST`/`CONTAINER_HOST`) se enmascaran: un montaje en solo lectura no impide `connect()`, y esos demonios podrían escribir en tu nombre.
> - Por defecto el comando corre en sus propios namespaces de **PID e IPC** (no ve ni puede enviar señales a procesos del host), en sesión nueva y con `--die-with-parent` para no dejar procesos huérfanos.

---

## Auditoría técnica y configuración

Si quieres ajustar la política de aislamiento, entender exactamente cómo se engancha en cada proveedor o auditar las garantías y limitaciones antes de instalarlo, despliega el bloque que te interese:

<details>
<summary><strong>Backends del sandbox de kernel y rendimiento medido</strong></summary>

| Backend | Plataforma | Detalles |
| :--- | :--- | :--- |
| **bubblewrap** (`bwrap`) | Linux (principal) | Requiere *user namespaces* sin privilegios. Aislamiento completo de montajes, `/tmp` efímero en `tmpfs`, enmascarado de sockets, namespaces de PID/IPC/red y `--die-with-parent`. |
| **Landlock** (helper en C) | Linux (*fallback*) | [`sandbox/linux/t3-plan-landlock.c`](sandbox/linux/t3-plan-landlock.c), compilado automáticamente por `install.sh` en `~/.cache/t3-plan/bin/t3-plan-landlock` si hay compilador de C. Funciona sin *user namespaces* (p. ej. dentro de contenedores). Usa un `TMPDIR` privado que se borra al acabar y aísla señales en ABI ≥ 6. Limitaciones: no bloquea cambios de metadatos (`chmod`, `utime`) ni puede enmascarar sockets de demonios. |
| **Seatbelt** (`sandbox-exec`) | macOS | **Experimental — aún sin validar en hardware macOS real.** Deniega `file-write*` salvo el directorio del plan y un `TMPDIR` privado. |

Antes de lanzar el comando, cada backend se comprueba al vuelo con los argumentos reales: si el principal no puede arrancar, cae limpiamente al siguiente en lugar de fallar a mitad de ejecución.

- **Sobrecoste medido** (Linux con `bwrap`): unos **45–50 ms** por comando envuelto en el sandbox (arranque del lanzador en Node.js + sonda previa), imperceptible frente a la latencia del modelo.

</details>

<details>
<summary><strong>Política y variables de entorno (modo strict, sin red, PIDs…)</strong></summary>

| Variable | Valores *(por defecto primero)* | Qué controla |
| :--- | :--- | :--- |
| `T3_PLAN_SANDBOX` | `auto` \| `strict` \| `off` | `auto`: usa el mejor backend disponible y, si ninguno funciona, avisa y mantiene la Capa 1. `strict`: fallo cerrado — rechaza cualquier comando de shell en modo Plan que requiera sandbox si este no puede aplicarse (las utilidades puras de solo lectura nunca lo necesitan). `off`: solo Capa 1. |
| `T3_PLAN_SANDBOX_BACKEND` | `auto` \| `bwrap` \| `landlock` \| `seatbelt` | Fuerza un backend concreto. |
| `T3_PLAN_SANDBOX_NET` | `allow` \| `deny` | `deny` corta la red (`bwrap --unshare-net`; Landlock bloquea TCP). Con `allow`, herramientas de consulta como `gh pr view` o `git ls-remote` siguen funcionando mientras la Capa 1 frena las mutaciones directas. |
| `T3_PLAN_SANDBOX_PID` | `isolate` \| `host` | `host` deja visibles los procesos del equipo (útil si quieres inspeccionar un servidor local con `ps`). |
| `T3_PLAN_CLAUDE_AUTO_APPROVE` | `auto` \| `off` | `auto`: solo en hilos de Claude lanzados en `full-access` (`--permission-mode=bypassPermissions`), evita tarjetas redundantes en modo Plan para búsquedas web, lecturas y comandos `Bash` ya protegidos por el sandbox de kernel (siempre que no existan reglas `deny`/`ask`). `off`: desactiva este puente y deja que Claude pida confirmación en modo Plan. |

> [!WARNING]
> **Fallo cerrado ante erratas:** si pones un valor no reconocido en cualquiera de estas variables, `t3-plan` nunca debilita el aislamiento; cae a la opción más restrictiva (`strict`, `deny`, `isolate`, u `off` para la auto-aprobación) y los avisos de política del sandbox aparecen en `/plan status` y `doctor.sh`.

**Dónde configurarlas:**
- **Claude Code:** en el bloque `env` de `~/.claude/settings.json` (o exportadas en el entorno desde el que arrancas T3 Code).
- **OpenCode:** en el entorno del servicio/servidor de OpenCode (reinicia el servicio tras cambiarlas, porque el plugin lee la política al cargarse).

</details>

<details>
<summary><strong>Integración interna: cómo se engancha en OpenCode y Claude Code</strong></summary>

#### OpenCode (`opencode/plugins/t3-plan.js`)
El evento `shell.hook("create.before")` de OpenCode no incluye `sessionID` y se dispara antes de inyectar `OPENCODE_SESSION_ID`. Para no romper nada:
- Solo mientras existe alguna sesión activa en `plan`, el plugin sustituye el shell por un *shim* generado en `~/.cache/t3-plan/opencode-shells/` con el **mismo nombre base** que tu shell real (`bash`, `zsh`…).
- Gracias a conservar el mismo nombre base, OpenCode construye los argumentos y evalúa sus reglas de permisos con la misma gramática, y el comando que ves en la interfaz de T3 Code ni se toca.
- En tiempo de ejecución, el *shim* compara `OPENCODE_SESSION_ID` contra las sesiones en modo Plan: esas (y sus subagentes) pasan por el sandbox; cualquier otra sesión hace `exec` directo al shell real. Los entornos remotos se dejan intactos.

#### Claude Code (`claude/hooks/plan-guard.mjs` y `claude/hooks/permission-rules.mjs`)
El hook `PreToolUse` reescribe los comandos no triviales de `Bash` hacia el lanzador usando `updatedInput` y sin `permissionDecision`. Además, como `EnterPlanMode` baja el modo interno de Claude de `bypassPermissions` a `plan` (lo que incluso en hilos `full-access` dispararía tarjetas por cada `WebSearch`, lectura bajo `~/` o `python3`/`cargo tree` encerrado en el sandbox), `t3-plan` registra también un hook `PermissionRequest` con cuatro reglas estrictas:
1. **Tus reglas de permisos nunca se debilitan:** si existe cualquier regla `deny` o `ask` aplicable a `Bash` (o a la herramienta concreta en el caso de `WebSearch`/`WebFetch`/`Read`…) en settings de usuario, proyecto o directorios padre, local, gestionados o en los flags `--settings`/`--disallowedTools` del proceso `claude`, el hook no reescribe ni auto-aprueba nada y deja actuar a Claude de forma nativa (la Capa 1 sigue aplicando; en `strict` se rechaza). Los ficheros de settings ilegibles se tratan de forma conservadora como si pudieran contener reglas, y `/plan status` te avisa cuando ocurre.
2. **Las utilidades puras de solo lectura se dejan nativas:** un escáner consciente de comillas (`scanAutoReadOnly`) reconoce comandos compuestos únicamente por utilidades locales incapaces de escribir o ejecutar otros programas (`ls`, `cat`, `rg`, `grep` con expresiones regulares entrecomilladas, `find`/`fd` sin `-exec`, `git status/log/diff/show/branch`, `sed -n 'N,Mp'`, redirecciones a `/dev/null` antes de `;` o `|`, etc.) mientras rechaza cualquier expansión entre comillas (`$(...)`, `` `...` ``, `$VAR`) o redirección real. Así corren de forma nativa sin sobrecoste de sandbox, mientras que scripts, `make`, `python3`, tests o binarios pasan a la Capa 2.
3. **Cero tarjetas innecesarias solo en hilos `full-access`:** únicamente cuando Claude se lanzó explícitamente con `--permission-mode=bypassPermissions` o `--dangerously-skip-permissions` (nunca en hilos supervisados, ni si `T3_PLAN_CLAUDE_AUTO_APPROVE=off`, ni si hay reglas `deny`/`ask`), `PreToolUse` aprueba `WebSearch`/`WebFetch` (salvo si `T3_PLAN_SANDBOX_NET=deny`) y `PermissionRequest` aprueba comandos `Bash` **solo si** son utilidades puras de solo lectura o están en su forma canónica envuelta con un backend real de kernel verificado. `ExitPlanMode`, `AskUserQuestion`, escrituras fuera de `~/.claude/plans` y herramientas MCP **nunca** se auto-aprueban.
4. **En hilos supervisados verás el lanzador:** cuando un hilo sin `full-access` pida permiso para un script o herramienta envuelta, la tarjeta mostrará `node …/plan-sandbox-exec.mjs --plan-dir … -c '<tu comando>'`. El hook reconoce su propia forma canónica para no envolverlo dos veces.

Además, como cada comando envuelto corre en un subshell aislado, un `cd carpeta` suelto en una llamada de `Bash` no persiste a la siguiente durante `/plan`; usa `cd carpeta && comando` o rutas absolutas.

</details>

<details>
<summary><strong>Garantías de seguridad, no interferencia y limitaciones conocidas</strong></summary>

#### Garantías
- **Cero parches a binarios:** nunca toca binarios de T3 Code, Claude Code ni OpenCode, ni modifica `opencode.jsonc` / `cli.json`.
- **Fusión segura en `~/.claude/settings.json`:** [`scripts/claude-settings.mjs`](scripts/claude-settings.mjs) crea una copia de seguridad inicial (`settings.json.t3-plan.bak`), escribe de forma atómica, respeta todas tus claves y hooks previos (`env`, `permissions`, `language`, `SessionStart`…) y al desinstalar elimina solo sus propias entradas.
- **Cero interferencia fuera de `/plan`:** las sesiones que no activan `/plan` reciben un *no-op* inmediato (`{}` en Claude; retorno temprano en OpenCode).
- **Sin escalada de privilegios:** los hooks nunca debilitan reglas `deny`/`ask` del usuario, nunca auto-aprueban nada en hilos supervisados (sin `--permission-mode=bypassPermissions`), nunca auto-aprueban comandos `Bash` no triviales sin sandbox de kernel verificado ni herramientas interactivas/MCP, y nunca abren permisos de escritura donde antes no los había; el lanzador rechaza directorios de plan que sean `/` o contengan tu `$HOME`.

#### Limitaciones conocidas (sin letra pequeña)
- Con `T3_PLAN_SANDBOX_NET=allow` (valor por defecto), un script indirecto podría hacer un `POST` HTTP; la Capa 1 solo frena mutaciones de red directas (`git push`, `gh pr create`, `curl -X POST`…). Si quieres aislamiento total de red, pon `T3_PLAN_SANDBOX_NET=deny`.
- El bus de sesión de D-Bus sigue accesible (herramientas como `gh` lo necesitan para leer credenciales del llavero), así que un programa podría pedirle acciones a un servicio de usuario local.
- Las herramientas MCP y las herramientas propias de ficheros de cada proveedor no son comandos de shell: se rigen por las reglas de edición de la Capa 1 y los permisos nativos del proveedor, no por el sandbox.
- En **macOS** (y otros sistemas no Linux), el hook de Claude no puede inspeccionar los flags de línea de comandos del proceso padre para verificar reglas de permisos, por lo que no reescribe comandos `Bash` allí (sí aplica la Capa 1). En OpenCode sobre macOS se usa el backend experimental Seatbelt.

</details>

<details>
<summary><strong>Batería de pruebas (<code>npm test</code>)</strong></summary>

```bash
npm test
```

Ejecuta **46 pruebas** con el runner nativo de Node (`node --test`), incluyendo pruebas reales contra el kernel (con `bubblewrap` y con el helper de Landlock compilado al vuelo si hay compilador de C):

- Bloqueo real de escrituras indirectas desde scripts, Python, Node.js y `make`.
- Escritura permitida en el directorio del plan y `/tmp` efímero limpio tras cada comando.
- Enmascarado de sockets de contenedores, aislamiento de PIDs y de red (`--net deny`), cierre completo del árbol de procesos con `SIGTERM` y fallo cerrado en modo `strict`.
- Ciclo completo de los hooks de Claude (bloqueo multiturno, desbloqueo por tarjeta **Implement Plan**, compuerta de reglas `deny`/`ask` por herramienta, `PermissionRequest` en hilos `full-access` frente a supervisados, clasificador de solo lectura consciente de comillas) y router por sesión de OpenCode con sesiones `plan` y `build` simultáneas.

</details>

---

## Actualizar y desinstalar

### Actualizar

Como la instalación funciona mediante enlaces simbólicos al directorio donde clonaste el repositorio, actualizar suele ser tan sencillo como hacer `git pull`:

```bash
cd ~/t3-plan
git pull
```

Si una actualización modifica los hooks o el helper en C de Landlock (`sandbox/linux/t3-plan-landlock.c`), vuelve a lanzar el instalador (es totalmente idempotente) y pásale el doctor:

```bash
./scripts/install.sh --all
./scripts/doctor.sh
```

*(Si han cambiado los hooks en `~/.claude/settings.json`, abre un hilo nuevo o reinicia el proceso de Claude para que los cargue al arrancar.)*

### Desinstalar

Quita enlaces simbólicos y entradas de `t3-plan` en `~/.claude/settings.json` sin tocar el resto de tu configuración:

```bash
cd ~/t3-plan
./scripts/uninstall.sh --all                 # O bien --claude / --opencode
./scripts/uninstall.sh --all --purge-cache   # Borra también estado de sesiones, helper de Landlock y shims de OpenCode
```

---

## Contribuciones y feedback

Este proyecto toca piezas bastante delicadas (hooks internos de Claude Code, el servidor de plugins de OpenCode, análisis de comandos de shell y sandboxing a nivel de kernel), así que seguro que hay detalles técnicos o casos borde que se me pueden estar escapando.

**Estoy totalmente abierto a ayuda, ideas y correcciones.** Si ves algo raro, una forma más limpia de resolver cualquier parte o un hueco que cerrar, me encantará leerte en una *issue* o revisar una *pull request*. Se agradece especialmente cualquier mano con:

- **Casos borde de shell o seguridad:** comandos de solo lectura que sigan disparando tarjetas de permiso sin motivo, o al revés, algún patrón que debería frenarse antes.
- **Pruebas en macOS real:** el *backend* de Seatbelt está escrito pero todavía no se ha podido validar en un Mac de verdad.
- **Otros entornos y shells:** configuraciones con `zsh`/`fish`, contenedores sin *user namespaces*, distros con políticas más estrictas o cambios que traigan futuras versiones de T3 Code, Claude Code u OpenCode.

Si te animas a mandar una PR, asegúrate solo de que pasan `npm test` y `./scripts/doctor.sh` en verde.

---

## Licencia

[MIT](LICENSE)
