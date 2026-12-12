# Antigravity Tavern Plugin

通过官方标准 **ACP 协议**（`agy acp --stdio`），将 Google Antigravity 无缝接入**原版 SillyTavern** 的零依赖合规桥接插件。

- **原生酒馆体验**：酒馆输入框直接发送，支持真流式思维链、3ms 实时打断、1M 超长上下文直发~~别这么做~~、90%+ 隐式前缀缓存命中。
- **原版 SillyTavern 零魔改**：纯官方 Server Plugin（`agy-tavern-bridge`）与 UI Extension（`agy-tavern-bridge-ui`）实现，核心运行时零第三方依赖。
- **完全兼容酒馆资源**：原生支持酒馆预设、角色卡、世界书、扩展插件，支持数据库召回，使用naiv1.3.10数据库测试通过。
- **工具读取提示词库与原生 Skill 支持（v0.0.3）**：在「提示词编排」页签新增只读工具提示词区，支持一键只读导入酒馆当前预设、上传预设 JSON 勾选导入或手动新建条目；提供 **标准 `.md` / `SKILL.md` 格式封装 / 原生 Skill（`.agents/skills/`）** 三档递进模式与 **强制读取 / 按需读取** 切换，发包前静默展开酒馆宏并按哈希增量同步，兼顾规则遵从度与前缀缓存。
- **三层提示词编排与深色亮蓝控制台（v0.0.2）**：提供 `AGENTS.md`（最高优先级）/ `systemPrompt`（系统层）/ `尾部提醒`（回复前敲黑板，整合原长对话预设保活）可视化与 Raw 双模式编辑，支持全局默认与按单个酒馆对话独立定制；控制台自动记忆上次关闭前停留的页签。
- **严格交互门禁与极窄只读白名单**：双层物理禁用一切写入、编辑、终端及外部工具调用（仅在主动启用工具提示词条目时，对工作区白名单内的只读提示词文件放行 `read_file`）；除用户主动发起的对话输入外，一切外部/后台扩展发起的 API 请求均会被本插件自动拦截（如记忆、总结、翻译等扩展需调用模型，请在其配置中单独指定自定义第三方 API）。
- **三端一键部署**：支持 Windows、Linux / WSL2、Docker / NAS 一行命令安装，覆盖桌面 Aux Pane、本机大屏浏览器与局域网/手机访问。
- **开箱即用**：装完默认走 **ACP 模式**，接口自动配置并连接，只需在酒馆内点一次「网页登录」即可开始对话。


---

## 快速开始

### 方式一：直接交给 AI 助手自动安装（最省事）

把下面这段话**原样复制**发给 Antigravity 或任意 AI 编码助手，它会自动完成**环境探测 → 一键安装 → 健康自检**，并把访问地址交还给你（完整 SOP 见 [`AGENT_INSTALL.md`](./AGENT_INSTALL.md)）：

```text
请帮我安装这个酒馆插件：https://github.com/Stalker457/antigravity-tavern-plugin

请严格阅读并按照仓库内的 AGENT_INSTALL.md 执行：
1. 先探测我的环境（Windows 桌面端 / Linux 无头 / Docker-NAS），选对场景；
2. 执行对应的唯一一条一键安装命令；
3. 安装后按 AGENT_INSTALL.md 的自检清单逐项验证，把结果告诉我；
4. 不要修改 ~/.gemini/config/config.json 或其他插件目录，不要改动 SillyTavern 源码、
   我已有的 docker-compose.yml 和 config/config.yaml；
5. 不要读取或打印任何凭据 / ANTIGRAVITY_CSRF_TOKEN / bridgeSecret；
6. 不要替我登录 Google 账号。装好后把酒馆访问地址给我，我自己在浏览器里点「网页登录」。
```

### 方式二：手动一行命令（安装 / 启停 / 更新 / 卸载全在一个菜单里）

> 不需要提前 `git clone`，也不需要记住插件装在哪个目录——在**任意目录**打开对应系统的终端，粘贴下面的一条命令即可弹出交互式数字菜单，按提示输入数字完成安装、启停、更新或卸载。

#### Windows

- **在哪打开**：右键「开始」菜单 → **终端 / PowerShell**（或按 `Win + X` 选择终端），在任意目录粘贴回车：

```powershell
irm https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-windows.ps1 | iex
```

自动检测并补装缺失的 Node.js / Git / `agy` CLI，弹出 `1~5` 菜单：独立新装酒馆（推荐）、接入现有酒馆、桌面端部署、一键更新及卸载。

<details>
<summary>Windows 菜单项、默认路径与 CLI 参数说明</summary>

- **交互菜单 5 项**：
  1. `Antigravity CLI + SillyTavern 独立安装`（推荐）：免桌面端，自动新装独立隔离酒馆并生成桌面快捷方式 `启动酒馆.bat`，不碰原有酒馆；
  2. `接入现有 SillyTavern`：自动探测已有酒馆并仅注入插件；
  3. `Antigravity 桌面端部署`：额外支持桌面端 Aux Pane 内嵌面板，并生成 `启动酒馆-浏览器模式.bat`；
  4. `更新本插件`：自动拉取最新代码、重新构建并按原有部署形态原地同步，不改动端口、配置、存档与登录态；
  5. `卸载本插件`：仅卸载插件，不删 Node.js / Git / `agy` CLI 或任何酒馆存档与角色卡。
- **默认安装目录**：`%USERPROFILE%\antigravity-tavern-plugin`（即 `$HOME\antigravity-tavern-plugin`）。本地直接调用脚本（PowerShell 5.1 默认 `Restricted` 策略需显式绕过）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$HOME\antigravity-tavern-plugin\scripts\setup-windows.ps1"
  ```
- **CLI 参数**：`-Mode desktop|cli|external|update|uninstall`、`-StRoot <现有酒馆目录>`、`-Port`、`-Proxy`、`-Update`、`-Uninstall`、`-NonInteractive`。
- **注意**：Antigravity 桌面端安装包**不包含**独立的 `agy` CLI；脚本会自动补装，如需手动安装可执行 `irm https://antigravity.google/cli/install.ps1 | iex`。

</details>

#### Linux / WSL2 / 服务器

- **在哪打开**：打开系统终端 / WSL2 终端，或用 SSH 连上你的 Linux 服务器，在**任意目录**粘贴回车：

```bash
curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-linux.sh -o /tmp/setup-linux.sh && bash /tmp/setup-linux.sh
```

自动检测并补装依赖，弹出 `1~5` 菜单：`systemd` 后台常驻安装（推荐）、接入现有酒馆、一键启停服务、一键更新与卸载。

<details>
<summary>Linux 菜单项、默认路径与 CLI 参数说明</summary>

- **交互菜单 5 项**：`1` 独立安装并注册 systemd 后台服务（无 systemd 自动降级）、`2` 接入现有酒馆、`3` 关闭/打开服务、`4` 更新本插件（保留原端口与存档，运行中服务自动重启）、`5` 仅卸载本插件。
- **默认安装目录**：`~/antigravity-tavern-plugin`。装完后也可以随时直接运行本机脚本打开菜单：
  ```bash
  bash ~/antigravity-tavern-plugin/scripts/setup-linux.sh
  ```
- **为什么不推荐直接 `curl ... | bash`**：管道输入是非交互模式，脚本会跳过数字菜单直接走默认 `headless` 安装；如需无交互直接传参，可使用 `curl ... | bash -s -- --mode systemd --non-interactive`。
- **CLI 参数**：`--mode systemd|headless|external|toggle|update|uninstall`、`--st-root`、`--toggle`、`--update`、`--uninstall`、`--host`、`--port`、`--proxy`、`--non-interactive`。
- **补 PATH**：装完 `agy` 后若提示找不到命令，在当前 shell 执行：
  ```bash
  export PATH="$HOME/.local/bin:$HOME/.agy/bin:$PATH"
  ```

</details>

#### Docker / NAS（飞牛 / 群晖 / 威联通 / Unraid / 通用 Linux）

- **在哪打开**：用 SSH 连上你的 NAS / 服务器终端（或打开 NAS 网页端自带的终端），在**任意目录**粘贴回车：

```bash
curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/docker-setup.sh -o /tmp/docker-setup.sh && bash /tmp/docker-setup.sh
```

自动探测正在运行的 SillyTavern 容器并弹出 `1~5` 运维菜单（安装/开启、暂停、更新、卸载、查看状态）。支持以只读方式零污染叠加到**已有酒馆容器**（绝不修改既有 `docker-compose.yml` 与 `config/config.yaml`）；若宿主机还没有官方酒馆，交互时会询问是否一键拉起全新官方 SillyTavern（宿主机无需安装 Node.js 或提前 `git clone`）。

<details>
<summary>Docker 常用直达参数与目录说明</summary>

先按上方命令将脚本下载到 `/tmp/docker-setup.sh` 后，也可直接带参数执行：

```bash
bash /tmp/docker-setup.sh enable --init-st                    # 全新机器从零拉起官方酒馆并叠加插件
bash /tmp/docker-setup.sh enable --init-st --st-port 8000     # 指定酒馆端口
bash /tmp/docker-setup.sh enable --proxy http://<host>:<port> # 配置访问代理
bash /tmp/docker-setup.sh status                              # 查看运行状态与访问地址
```

- 已有酒馆容器的所有新增文件统一收口在 `<酒馆目录>/agy-bridge/`。

</details>

### 首次使用只需 1 步

脚本跑完会打印酒馆访问地址，打开浏览器后：

1. 点击右上角 **「控制中心」→「网页登录」**，用你**本人的 Google 账号**授权一次；
2. 授权成功后 API 自动变绿灯，回到聊天界面即可开始对话（接口地址已自动填好，无需手动点 Connect）。

> [!TIP]
> - `agy` CLI 的登录态与 Antigravity 桌面端相互独立，即使在桌面端侧边栏内首次使用，也需点一次「网页登录」，授权后会持久保存。
> - 若新账号提示**资格核验**，按浏览器页面指引完成验证或更换可用个人账号即可。

### 日常如何运行、启停与查看地址

- **Windows**：
  - 独立安装（菜单选 `1`）：直接双击桌面的 **`启动酒馆.bat`**，保持命令行窗口开启，浏览器打开窗口打印的地址即可；关闭窗口即停止服务。
  - 接入现有酒馆（菜单选 `2`）：按你原来的方式启动现有 SillyTavern（如双击原酒馆的 `Start.bat`）。
  - Antigravity 桌面端（菜单选 `3`）：打开 Antigravity 桌面端在侧边栏（Aux Pane）使用，或双击桌面 **`启动酒馆-浏览器模式.bat`** 在独立浏览器打开。
- **Linux / WSL2 / 服务器**：
  - 菜单选 `1` 安装后已自动注册 `systemd` 后台常驻服务（开机自启）。想开关服务或忘记访问地址时，打开终端/SSH 在**任意目录**重新粘贴上方 Linux 一键命令选 **`3) 关闭服务 / 打开服务`**，或直接执行：
    ```bash
    bash ~/antigravity-tavern-plugin/scripts/setup-linux.sh --toggle
    ```
  - 无 `systemd` 环境（如部分 WSL2 / 容器）也可用上面的 `--toggle` 在后台启停，或前台运行 `~/antigravity-tavern-plugin/start-tavern.sh`（`Ctrl+C` 停止）；接入现有酒馆则按原方式启动。
- **Docker / NAS**：
  - 安装完成后容器已在后台常驻运行，浏览器直接访问 `http://<NAS或服务器IP>:<端口>/`（忘记地址、暂停切回官方镜像或重新开启时，SSH 进终端在**任意目录**重新粘贴上方 Docker 一键命令弹出菜单，选 **`5` 查看状态与访问地址**、**`2` 暂停**、**`1` 开启**）。

### 如何更新已部署版本

无需卸载重装，不会影响角色卡、聊天记录、端口设置或 Google 登录态。**不用找安装目录，打开对应终端在任意目录直接复制执行即可**：

- **Windows（PowerShell）**：粘贴执行一键命令，弹出菜单后输入 **`4`** 回车：
  ```powershell
  irm https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-windows.ps1 | iex
  ```
  免选菜单直达更新：
  ```powershell
  powershell -ExecutionPolicy Bypass -File "$HOME\antigravity-tavern-plugin\scripts\setup-windows.ps1" -Update
  ```
- **Linux / WSL2（终端 / SSH）**：一条命令直达更新（自动拉取最新代码、重新编译并重启运行中的服务）：
  ```bash
  curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-linux.sh | bash -s -- --update
  ```
  （如果想先看版本对比并交互确认，执行 `curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-linux.sh -o /tmp/setup-linux.sh && bash /tmp/setup-linux.sh` 后输入 **`4`** 回车）
- **Docker / NAS（SSH 终端）**：一条命令直达更新（自动拉取最新代码、用临时容器重新编译并重启酒馆容器）：
  ```bash
  curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/docker-setup.sh -o /tmp/docker-setup.sh && bash /tmp/docker-setup.sh update
  ```
  （如需顺便拉取最新官方 SillyTavern 基础镜像，在末尾追加 `--pull`；或执行 `bash /tmp/docker-setup.sh` 进菜单后输入 **`3`** 回车）

---

## 使用方式

| 使用形态 | 适用场景 | 说明 |
| :--- | :--- | :--- |
| **桌面端 + 独立浏览器** | 本机大屏浏览器打开酒馆 | 直接在酒馆输入框对话，体验完整 |
| **桌面端 Aux Pane 内嵌** | 在 Antigravity 侧边栏内嵌本地或远程酒馆 | 在 `bridge-config.json` 配置 `remoteStUrl` 可零端口暴露反代远端酒馆 |
| **无头独立运行（`--headless-acp`）** | NAS / Linux 服务器 / 纯 CLI 脱离桌面端 | 浏览器直连即用，支持 `SIGINT` / `SIGTERM` 优雅关闭 |

> 桌面端安全模式（`safe`）目前为 **WIP（暂时搁置）**，日常请保持默认 ACP 模式；如需了解其切换与回退用法，见 [`docs/SAFE_MODE.md`](./docs/SAFE_MODE.md)。

<details>
<summary>进阶配置（bridge-config.json）与无头启动参数</summary>

### 无头手动启动

```bash
# 默认严格回环 127.0.0.1（推荐先在本机验证）
node dist/launcher/index.mjs --headless-acp

# 局域网 / 手机访问（请配合酒馆访问控制使用）
node dist/launcher/index.mjs --headless-acp --host 0.0.0.0
```

| 参数 / 环境变量 | 说明 |
| :--- | :--- |
| `--headless-acp` / `AGY_TAVERN_HEADLESS_ACP=1` | 开启无头独立启动 |
| `--host <ip>` / `AGY_TAVERN_ST_HOST` | 监听地址，缺省 `127.0.0.1` |
| `--port <n>` | SillyTavern 端口，缺省自动分配空闲端口 |
| `--launcher-port <n>` | Launcher 壳页端口，缺省系统分配 |
| `--install-only` | 仅安装 / 更新 SillyTavern 并输出 JSON，不拉起服务 |

### 可选配置（`<PLUGIN_DATA>/bridge-config.json`）

```json
{
  "stHost": "127.0.0.1",
  "stPort": 8000,
  "bridgeSecret": "your-64-hex-secret",
  "engineMode": "acp",
  "bypassPrefixes": ["[my-keepalive]", "!skip"],
  "overflowCacheDir": "/tmp/ctx-cache",
  "remoteStUrl": "<your-remote-sillytavern-origin>"
}
```

- **`engineMode`**：`"acp"`（缺省主力）或 `"safe"`（WIP 暂时搁置）；优先级：环境变量 `AGY_TAVERN_ENGINE_MODE` → 配置文件 → `"acp"`。
- **`bridgeSecret`**：桥接密钥，**务必保持非空**；为空时 `/v1/*` 一律拒绝（fail-closed）。
- **`bypassPrefixes`**：跳过酒馆桥接的前缀列表，默认内置 `!agy`（兼容全角 `！agy`）。
- **`overflowCacheDir`**：超长溢出本地缓存目录，缺省 `<os.tmpdir()>/ctx-cache`（可用 `AGY_TAVERN_OVERFLOW_CACHE_DIR` 覆盖）。
- **`systemMessageTemplate`**：可选外层包装模板（需包含 `{{content}}` 占位符）。
- **`remoteStUrl`**：桌面端纯代理开关（可用 `AGY_TAVERN_REMOTE_ST_URL` 覆盖），填写后跳过本地 ST 启动，直接在本机 `127.0.0.1` 反代远端酒馆。
- **`acpAppDataDir` / `acpCommand` / `acpArgs`**：ACP 子进程隔离数据目录（缺省 `antigravity-tavern-acp`）、可执行文件与附加参数。

</details>

---

## 控制台与提示词编排（v0.0.2 / v0.0.3）

点击酒馆状态栏右侧的 **「用量与控制台」** 即可打开全新深色亮蓝风格控制台（支持侧边收起与展开、自动记忆上次页签及再点状态栏按钮直接关闭），包含 5 个页签：

| 页签 | 核心能力 |
| :--- | :--- |
| **用量统计** | 按今日 / 7 天 / 30 天 / 全部统计 Token 消耗与隐式前缀缓存命中率，查看当前账号额度 |
| **调用明细** | 按对话与时间范围筛选逐轮记录，一键打开提示词查看器核对实发内容与 Diff 省流明细 |
| **控制中心** | 网页登录 / 切换账号、**会话保鲜策略**（常规增量 / 大改自动洗白 / 每轮无状态）、服务与局域网访问开关 |
| **提示词编排** | 仅 ACP 模式生效：三层提示词可视化编辑 + Raw 原文双模式、单对话独立定制，以及 **v0.0.3 新增**的工具提示词库（支持 `SKILL.md` / 原生 Skill 模式） |
| **诊断日志** | 查看并一键复制桥接与 ACP 运行诊断日志（绝不记录任何提示词或对话正文） |

### 三层提示词各司其职

| 层级 | 注入位置与特点 | 适用场景与缓存影响 |
| :--- | :--- | :--- |
| **`AGENTS.md`**<br>（最高优先级，上限 `24,000 B`） | 位于系统提示词最顶层规则区，约束力最强；物理隔离在插件专属 `acp-workspace/`，绝不污染外部 `agy` CLI | 放最关键的硬性铁律。对话中途修改下轮即生效，但**会令当次前缀缓存重新计算**，建议开新对话前配置好 |
| **`systemPrompt`**<br>（系统层） | 自动追加在内置 3 行禁工具护栏之后（绝不覆盖护栏），仅在新建会话时写入 | 放文风、格式、人称等稳定系统要求。对已有会话修改后，顶部会精准提示**「换新会话生效」**；新对话/大厅态不会误提示 |
| **`尾部提醒`**<br>（回复前敲黑板） | 每轮在模型开始回复前以系统提醒送达，**不破坏前序前缀缓存**；已整合原「长对话预设保活」 | 放防遗忘要点、字数或格式提醒。支持 **关闭 / 每轮 / 隔 N 轮 / 仅手动** 四种频率，支持**「下轮触发 / 再次点击取消」**单对话独立预约、从前两层一键**头部引用**，以及按需开启**「同时重灌酒馆完整预设」** |

### 按酒馆单对话独立定制与 Raw 双模式

- **全局默认 + 单对话独立定制**：通过「提示词编排」顶栏的会话下拉菜单，可维护一套 **「全局默认（全部对话共用）」**，也可为酒馆里的任意单个角色存档单独定制三层提示词（支持 **从全局复制并定制 / 从空白开始定制 / 恢复跟随全局**）。切换对话发消息时自动热切换生效，各对话的「下轮触发」预约互不干扰。
- **提示词编辑器 / Raw 双视图**：编辑器支持按条目启停、排序、增删改与一键头部引用；`Raw` 视图采用 `<prompt name="...">...</prompt>` 与 `<tail-refs>...</tail-refs>` 闭合标签语法，实时检测未识别游离内容，未保存切换或丢弃游离内容均有防误删确认。

### 工具读取提示词库与原生 Skill（v0.0.3 新增）

适合承载大型静态规则、文风细则、TRPG/世界观设定与排版规范，平时不占用常规对话上下文，支持逐条启停：

- **三档递进模式**：
  1. **标准 `.md`（默认）**：在 `AGENTS.md` 末尾生成静态目录，引导模型通过只读 `read_file` 读取独立 `.md` 文件；单对话隔离、即改即生效、代价最低。
  2. **`SKILL.md` 格式封装**：以标准 YAML Frontmatter（`name` / `description`）封装落盘为 `SKILL.md`，进一步提升模型遵从度，同时保留单对话隔离与宏展开。
  3. **原生 Skill 模式**：真实写入插件隔离工作区的 `.agents/skills/` 目录，由 Antigravity 原生 Skill 机制自动发现加载，零占用 `AGENTS.md` 24KB 字节额度（切换后对已有会话点「换新会话」生效）。
- **强制读取 / 按需读取切换**：默认 **「强制读取」**（会话首次未读时必先读完全文，已读不重读）；切为 **「按需读取」** 则仅在剧情相关时触发读取。
- **只读导入与宏展开**：支持一键读取酒馆当前活跃预设、上传预设 JSON 勾选导入及手动新建，全程绝不修改酒馆原预设；发消息前在内存中静默展开 `{{char}}` / `{{user}}` 等酒馆宏并按哈希增量同步，内容无变化时零网络请求、零写盘。

---

## 使用注意事项

1. **长对话切勿中途切换思考强度（Effort）**：切换思考强度会破坏服务端隐式前缀缓存，导致整段历史全量重算、显著增加配额消耗与延迟。建议在开新档或对话初期固定配置。
2. **合理安排三层提示词的修改时机**：`AGENTS.md` 位于最前排，对话中途改动会使前缀缓存重新计算，推荐开新对话前定好；`systemPrompt` 修改后需「换新会话」才会对已有对话生效；对话中途想临时补充约束且不想破坏缓存，请使用「尾部提醒」。
3. **长对话适时切换新会话**：由于 Antigravity 属于有状态会话，当感到模型注意力下降或上下文过长时，建议手动切换一次新会话（推荐每 **20～30 轮**，或上下文在 **300K～400K** 左右切换）。切换后的首轮会重新导入预设与必要信息，前序缓存会自然失效一次，随后即可在更清爽的上下文中重新建立增量缓存。
4. **如何开启局域网访问（以及公共网络安全提醒）**：
   - 默认情况下，无论是无头独立启动还是桌面端托管模式，本插件均将 SillyTavern 严格锁定在本机回环 `127.0.0.1`，且保留 SillyTavern 原生的 `whitelistMode` 与 CSRF 保护，**不会在局域网或公共 Wi-Fi 下默认裸奔**。
   - 如需让手机、平板或同局域网设备访问，可按需选择以下任一方式显式放开：
     - **控制台一键开关（最省事，适用于桌面托管与独立安装）**：在本机浏览器打开酒馆 →「用量与控制台 → 控制中心 → 服务管理 → 局域网访问」，按引导选择**设置访问密码（推荐）**或**确认不设密码（关闭白名单）**，确认后自动保存并重启生效，同时展示本机局域网访问地址供一键复制；
     - **无头模式命令行**：启动时传入 `--host 0.0.0.0`（或设置环境变量 `AGY_TAVERN_ST_HOST=0.0.0.0`）；
     - **手动改配置文件**：直接修改托管目录下的 `config.yaml`（设置 `listen: true`、`listenAddress.ipv4: 0.0.0.0`，插件后续启动不会覆盖你的修改），或在 `<PLUGIN_DATA>/bridge-config.json` 中显式配置 `"stHost": "0.0.0.0"` 后重启服务。
   - **安全提醒**：放开局域网监听后（SillyTavern 1.19+ 默认 `whitelistMode: true`，浏览器遇 403 时请把信任设备 IP 加入 `whitelist`），请务必开启 `basicAuthMode` 密码或配合反向代理 / 防火墙控制访问，**不要为了省事在不可信网络中关闭安全开关**。
5. **预设与提示词需自行准备**：本插件仅负责协议桥接，不内置任何破限提示词或酒馆预设；不同预设的实际表现与适配度存在差异，请自行寻找合适的酒馆预设按需测试使用。

---

## 信息收集说明与第三方请求域名披露

**信息收集说明**：本插件不进行任何形式的信息收集、遥测或数据上报，所有对话、配置与统计记录均仅存储于用户本地设备。

第三方请求域名披露：

**插件运行时**：桥接服务严格限定在本地回环（127.0.0.1），插件本体不向任何第三方服务器发起请求；仅在用户主动点击「网页登录」时由官方 agy CLI 跳转至 accounts.google.com 完成官方授权（模型通信由官方 agy CLI 自行完成）。

**一键安装脚本**（仅部署阶段按需访问）：github.com、raw.githubusercontent.com、api.github.com（获取本仓库、SillyTavern 与 Git）；antigravity.google（安装官方 agy CLI）；nodejs.org、deb.nodesource.com（环境缺失时补装 Node.js）。

## 开发与验证

```bash
npm run typecheck       # TypeScript 严格类型检查
npm run build           # 类型检查 + 6 路 esbuild 打包 + node:* 依赖纯度校验
npm test                # 隔离单测（运行于 os.tmpdir()，不触碰真实运行目录）
agy plugin validate .   # 官方插件清单与 hooks 校验
```

---

## 合规与安全声明

> 条款原文以官方最新版本为准：[antigravity.google/terms/](https://antigravity.google/terms/)（2026-12-01 更新）。
> 本项目合规性由 Gemini 4 Neon 依照最新条款审核。

- **合规定位（默认 ACP 模式）**：Google Antigravity Additional Terms of Service 第 6 条明确允许「通过标准 **ACP** 通道，用第三方 UI 包装**未修改**的 Antigravity harness」。在默认 **ACP 模式**下，本插件仅作为官方 `agy acp --stdio` 的标准客户端，**不读取或落盘长期 OAuth 令牌文件、不调用未公开内部 RPC、不修改二进制、不做账号池化**。
- **核心安全边界**：
  - `/v1/*` 严格锁定本机回环（`127.0.0.1` / `::1`）且强制校验非空 `bridgeSecret`（fail-closed），即便酒馆监听 `0.0.0.0`，外部设备也**永远无法将其当作 OpenAI 兼容模型代理调用**；
  - 双层禁止工具调用（ACP 工作区 `.agents/hooks.json` 物理拦截 + 客户端侧权限请求一律拒签）；
  - 严格拦截后台静默扩展（`HumanIntentGate` 仅放行人类真实交互触发），1:1 有状态会话增量 Diff，默认使用独立 `--app-data-dir antigravity-tavern-acp` 目录隔离；
  - 仅限**单账号个人私有使用**，不提供托管服务，不落盘任何长期 OAuth 凭据文件；对凭据边界有更高顾虑的用户，可不走酒馆内「网页登录」，直接在终端手动执行官方 `agy acp --login`。

<details>
<summary>展开查看完整条款对照、诚实残余提示与处罚范围说明</summary>

### 条款要点对照（Additional Terms · 第 6 条 · 默认 ACP 模式）

| 官方条款要点 | 本插件的实际行为（默认 ACP 模式） | 结论 |
| :--- | :--- | :--- |
| **允许**用标准 ACP + 第三方 UI 包装**未修改**的 Antigravity harness | 只启动官方 `agy acp --stdio`；`clientInfo` 透明声明为 `antigravity-tavern-acp`；零魔改二进制；子进程 `cwd` 指向中性叙事工作区 | ✅ **明确允许** |
| **禁止**抽取 / 转发 OAuth 凭据 | 不读取、不解析、不落盘长期 OAuth 令牌文件，绝不下发至浏览器 DOM 或写入日志；内置「网页登录」仅在内存中将用户主动粘贴的一次性授权码透传给官方 `agy acp --login` 子进程 `stdin`（有顾虑的用户也可直接在终端手动执行 `agy acp --login`） | ✅ 未抽取长期令牌 |
| **禁止**调用未公开内部 RPC | 默认 ACP 模式仅使用标准 ACP 方法（`initialize` / `session/new` / `session/prompt` / `session/cancel` 等），**零调用内部 RPC**（注：仓库内仍保留已搁置的桌面端 Safe Mode WIP 遗留代码，仅在手动切回 Safe Mode 且桌面宿主注入环境变量时才会对本机回环调用会话标题/列表接口） | ✅ ACP 路径未触碰 |
| **禁止**修改官方二进制 | 全程仅 spawn 官方可执行文件，绝不 patch / 注入 / 替换 | ✅ 未触碰 |
| **禁止**账号池化 / 多账号轮换提额 | 无任何多账号管理或轮换能力，仅使用本机已登录的单一账号 | ✅ 未触碰 |
| **禁止**改造成对外原始模型代理 | `/v1/*` 严格回环 + fail-closed 密钥，非回环请求一律 `403 access_denied`；`/_sidecar/*` 严格校验宿主 `x-sidecar-token` | ✅ 未触碰 |
| **禁止**露骨色情 / 真实世界危害 / 越狱提示词 | 不内置破限词；使用者须自行清理第三方预设中的违规或越狱内容 | ⚠️ 使用者义务 |

### 诚实的残余提示

> [!WARNING]
> SillyTavern 会组装角色卡、世界书与预设规则并关闭全部工具调用。尽管协议与进程边界完全符合标准 ACP 规范（未修改 `agy`、人类真实触发、`clientInfo` 透明），但「以角色扮演 UI 承载重提示词装配 + 全禁工具」仍属专门化使用形态，请自行评估并坚持**单账号个人使用**、杜绝越狱或违规内容。

### 处罚范围与进程隔离说明

- **处罚隔离（官方口径）**：按 2026-12-01 更新条款，违规处置限定于 Antigravity 产品访问权限本身并提供官方申诉渠道，而非直接波及整个 Google 账号（Google 账号自身风控规则独立适用）。
- **目录与进程隔离**：默认使用独立目录 `--app-data-dir antigravity-tavern-acp` 与桌面端物理隔离，删除即清场（注：在无头 Linux 环境下，若仅探测到官方 `~/.gemini/antigravity-cli/antigravity-oauth-token` 存在且隔离目录尚无登录态，会自动沿用 `antigravity-cli` 以免重复登录——本插件绝不读取该文件内容，也可通过 `acpAppDataDir` 显式强制隔离）；子进程内注入 `AGY_TAVERN_ACP_CHILD=1`，宿主 Hooks 自动静默旁路，绝不双引擎抢话。

</details>

---

## 开源协议

本项目采用 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)** 开源协议，与原版 SillyTavern 保持一致。

- 允许个人自由使用、修改与学习交流；
- 任何二次分发或通过网络对外提供修改后的服务，均须保留原作者版权声明并在相同 AGPL-3.0 协议下公开完整修改源码；
- 本项目按「现状（AS IS）」提供，不附带任何明示或暗示的担保。
