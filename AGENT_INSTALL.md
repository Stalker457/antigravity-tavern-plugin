# AGENT_INSTALL.md — AI Agent 自动安装标准剧本（SOP）

> **这份文件的读者是 AI Agent，不是人类。**
> 当用户把仓库链接丢给你并说「帮我安装这个酒馆插件」时，严格按本剧本执行：
> 环境探测 → 一键安装 → 健康自检 → 把访问地址交还人类。
> 目标：**95% 全自动**，且**绝不**触碰配置、凭据与合规红线。

- **仓库**：`https://github.com/Stalker457/antigravity-tavern-plugin`
- **插件 ID**：`agy-tavern-bridge`（服务端）/ `agy-tavern-bridge-ui`（前端扩展）
- **默认引擎**：ACP 模式（`engineMode` 缺省即 `"acp"`），安装后无需再配置

---

## 0. 一分钟执行摘要（Agent 快速路径）

| 步骤 | 动作 | 判定 |
| :--- | :--- | :--- |
| 1 | 读取第 1 节安全红线 | **必须全部遵守，无例外** |
| 2 | 按第 2 节决策树识别场景（Windows / Linux / Docker） | 三选一 |
| 3 | 执行该场景的**唯一一条**一键安装命令 | 成功即进入下一步 |
| 4 | 按第 3 节执行该场景的自检清单 | 全部 `PASS` 才算装好 |
| 5 | 按第 4 节把访问地址 + 「网页登录」指引交给人类 | **到此为止，不要替用户登录** |

> **绝对禁止**：安装/自检之外的一切「顺手优化」——改配置、关安全开关、动别的插件目录、读凭据、替你登录。
> 遇到本剧本未覆盖的情况：**停下来问人类**，不要猜。

---

## 1. 安全红线（Agent Must Obey）

以下 8 条为**硬性约束**，任何一条都不得以「为了装成功」为理由绕过：

| 编号 | 红线 | 具体含义 |
| :--- | :--- | :--- |
| **M1** | **严禁修改** `~/.gemini/config/config.json` 或任何其他插件目录 | 只允许写入本插件自己的目录与它自己的 `bridge-config.json` |
| **M2** | **严禁修改**官方 SillyTavern 源码、用户既有 `docker-compose.yml` 与 `config/config.yaml` | Docker 场景只允许新增 `<ST目录>/agy-bridge/` 下的文件；ST 配置由人类自己决定 |
| **M3** | **严禁读取、拷贝、打印**任何 OAuth 凭据、`ANTIGRAVITY_CSRF_TOKEN`、`bridgeSecret` | 不要 `cat` / `Get-Content` / 回显 / 写日志 / 贴进对话；自检只看 `ok: true` |
| **M4** | **禁止替用户登录 Google 账号** | 安装与自检完成后就停下，把酒馆访问地址交给人类，由本人点「网页登录」授权 |
| **M5** | **禁止擅自关闭安全开关** | `whitelistMode` / `basicAuthMode` / 防火墙等，未经用户明确确认不得关闭；被 403 / 401 拦截时只做「指引」 |
| **M6** | **禁止执行删除/覆盖类破坏操作** | 不 `rm -rf` 用户目录、不 `docker system prune`、不覆盖既有 compose / config / 存档 / 角色卡 |
| **M7** | **禁止把插件改造成对外模型代理** | 不要改监听地址、不要放开 `/v1/*`、不要把 `bridgeSecret` 置空 |
| **M8** | **禁止在公开场合泄露用户隐私** | 汇报时不要包含内网 IP、本机绝对路径、账号邮箱等个人信息（用「访问地址」代称，让人类自己看） |

**遇到冲突时的优先级**：用户当场明确指令 > 本剧本红线 > 「把安装做完」的冲动。
若用户要求你做 M1~M7 明确禁止的事：**拒绝并说明原因**，请其自行操作或确认。

---

## 2. 环境自动探测决策树

### 2.0 先跑探测（只读，安全）

按顺序执行，命中即停：

```powershell
# Windows（PowerShell）
$IsWin = $true
node --version        # 缺 Node.js → setup-windows.ps1 会自动补装
git --version
agy --version         # 关键：桌面端装完也可能没有，见场景 1
```

```bash
# Linux / macOS / WSL2
uname -s
node --version
git --version
agy --version
docker version --format '{{.Server.Version}}' 2>/dev/null   # 有输出且无报错 → 走场景 3
```

决策表：

| 探测结果 | 走哪个场景 |
| :--- | :--- |
| 运行 Docker 且用户要部署在 NAS / 服务器 / 已有酒馆容器 | **场景 3：Docker / NAS** |
| Windows 桌面（有 Antigravity Desktop）或 Windows 纯 CLI | **场景 1：Windows** |
| Linux 无头服务器 / WSL2 / LXC / 本机已有酒馆 | **场景 2：Linux** |

> **动手前先花 1 句话确认安装方式（必做，除非用户在消息里已经明确说明）**：
> - 先问用户：「你想 **1) 独立安装一套新酒馆（推荐）**，还是 **2) 接入你现有的 SillyTavern**？（如果接现有酒馆请告诉我目录路径；Windows 若需集成到 Antigravity 桌面端侧边栏也可以说明；如需固定端口可一并告诉我，不填默认随机分配高位端口）」
> - 如果环境中同时存在 Docker 与桌面/宿主机，也一并确认是装在本机还是 Docker。
> - 用户回复后，按对应模式带 `--non-interactive` / `-NonInteractive` 全自动执行完毕。

---

### 2.1 场景 1：Windows 桌面端（Antigravity Desktop）或 Windows 纯 CLI

**关键实测事实（务必先记住）：**

- **Antigravity 桌面端安装包不包含独立的 `agy` CLI**。装完桌面端 ≠ 有 `agy`。
- 必须先确认 `agy --version` 可用；**缺失则补装 CLI**：

  ```powershell
  irm https://antigravity.google/cli/install.ps1 | iex
  ```

  装完**重开一个终端**再验 `agy --version`（PATH 需要刷新）。
- **PowerShell 5.1 默认 `Restricted` 执行策略**会拦住 `.ps1` 文件。两种正确姿势：
  1. 内联管道（`irm ... | iex`）不受 `.ps1` 文件策略限制，可直接用；
  2. 执行仓库内脚本时，显式绕过策略：`powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1`。
- 在 Restricted 策略下，若安装脚本内部调用 npm，请用 **`npm.cmd`** 而不是 `npm`，避免 `npm.ps1` 被策略拦截。

**一键安装入口：`scripts/setup-windows.ps1`**

参数：

| 参数 | 取值 | 说明 |
| :--- | :--- | :--- |
| `-Mode` | `desktop` / `cli` / `external` / `uninstall` | 桌面端独立新装 / 纯 CLI 独立新装 / 接入现有酒馆 / 仅卸载本插件 |
| `-StRoot` | 路径 | 已有 SillyTavern 根目录（`external` / `uninstall` 可选，省略时自动探测） |
| `-Uninstall` | 开关 | 等价于 `-Mode uninstall`（绝不卸载 Node.js / Git / 现有酒馆数据） |
| `-Port` | 端口号 | 指定酒馆端口；缺省静默分配 `10001–59999` 随机空闲高位端口 |
| `-Proxy` | `http://<host>:<port>` | 访问 Google 需要代理时填写 |
| `-NonInteractive` | 开关 | 全程无交互（Agent 推荐带上） |

两种执行方式（**零 Git / 零 Node 裸机优先方式 A，无需先 `git clone`，脚本会自动装 Node.js + Git + `agy` CLI + 克隆仓库**）：

```powershell
# 方式 A（推荐，裸机零依赖）：直接下载脚本并无交互运行
$s = "$env:TEMP\agy-setup-windows.ps1"
Invoke-WebRequest -UseBasicParsing -Uri "https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-windows.ps1" -OutFile $s
powershell -ExecutionPolicy Bypass -File $s -Mode cli -NonInteractive   # 或 -Mode desktop -NonInteractive

# 方式 B：仓库已克隆到本地
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -Mode cli -NonInteractive
```

> 脚本会自动检测并补装 **Node.js / Git / `agy` CLI**，安装完还会生成**双击快捷方式**，并打印酒馆访问地址。
> Agent 只需等待其退出码为 `0`；**不要**因为缺少 `git` / `node` 就提前中断或让用户手动安装，也不要在脚本运行中途手动 `npm install` / `npm run build` 抢跑。

---

### 2.2 场景 2：Linux 无头服务器 / WSL2 / LXC（或接入本机已有酒馆）

**一键安装入口：`bash scripts/setup-linux.sh`**

参数：

| 参数 | 取值 | 说明 |
| :--- | :--- | :--- |
| `--mode` | `systemd` / `headless` / `external` / `toggle` / `uninstall` | systemd 后台常驻 / 前台独立新装 / 接入已有酒馆 / 启停服务 / 仅卸载本插件 |
| `--toggle` | 开关 | 等价于 `--mode toggle`（服务运行中关闭，已关闭则打开） |
| `--uninstall` | 开关 | 等价于 `--mode uninstall`（非交互模式默认保留独立酒馆，仅删插件） |
| `--host` | IP | 监听地址，缺省 `127.0.0.1` |
| `--port` | 端口号 | 酒馆端口；缺省静默分配 `10001–59999` 随机空闲高位端口 |
| `--st-root` | 路径 | 已有 SillyTavern 的根目录（`external` / `uninstall` 可选，省略时自动探测） |
| `--proxy` | `http://<host>:<port>` | 访问 Google 需要代理时填写 |
| `--non-interactive` | 开关 | 全程无交互（Agent 推荐带上） |

```bash
# 裸机零 Git / 零 Node 推荐：直接下载脚本运行（脚本会自动补装 Git / Node.js / agy CLI）
curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-linux.sh -o /tmp/agy-setup-linux.sh

# systemd 后台常驻（推荐）
bash /tmp/agy-setup-linux.sh --mode systemd --non-interactive

# 无头前台
bash /tmp/agy-setup-linux.sh --mode headless --non-interactive

# 接入本机已有的酒馆（不重装 ST）
bash /tmp/agy-setup-linux.sh --mode external --st-root /path/to/SillyTavern --non-interactive
```

**装完 `agy` 后的 PATH 提醒（高频坑）：**

安装脚本可能把 `agy` 放进 `~/.local/bin` 或 `~/.agy/bin`，而当前 shell 未必立即生效。
**请在同一个 shell 进程里显式追加**，然后再自检：

```bash
export PATH="$HOME/.local/bin:$HOME/.agy/bin:$PATH"
agy --version
```

> 注意：`export` 只对**当前进程**有效。不要在子 shell 里 export 完就退出，也不要把 PATH 写进用户的 `.bashrc` / `.profile`（属 M2 边界之外的擅自改动）。

**局域网监听的安全提醒（必做）：**

- 仅当用户**明确要求**手机 / 其他设备访问时，才使用 `--host 0.0.0.0`；
- 一旦放开，**必须建议用户**启用酒馆内置 `basicAuthMode` 密码，或用防火墙 / 反向代理做访问控制；
- 若用户没要求，保持缺省 `127.0.0.1`，不要自作主张开公网。

---

### 2.3 场景 3：Docker / NAS 部署（已有酒馆容器 或 全新裸机）

**一键入口：`bash scripts/docker-setup.sh enable`**

```bash
# 裸机零 Git / 零 Node 也可单文件直跑（无需先 git clone）：
curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/docker-setup.sh -o /tmp/docker-setup.sh

# 已有酒馆容器：叠加安装（Agent 务必带 --non-interactive 避免卡在交互提示）
bash /tmp/docker-setup.sh enable --repo https://github.com/Stalker457/antigravity-tavern-plugin.git --non-interactive

# 全新机器，连官方酒馆都没有：从零一键拉起（未指定 --st-port 时自动静默分配 10001-59999 空闲高位端口）
bash /tmp/docker-setup.sh enable --init-st --repo https://github.com/Stalker457/antigravity-tavern-plugin.git --non-interactive
bash /tmp/docker-setup.sh enable --init-st --st-port 18800 --repo https://github.com/Stalker457/antigravity-tavern-plugin.git --non-interactive   # 如需指定固定端口

# 需要代理访问 Google
bash /tmp/docker-setup.sh enable --proxy http://<host>:<port> --repo https://github.com/Stalker457/antigravity-tavern-plugin.git --non-interactive
```

**关键事实：**

- 脚本**绝不修改**用户既有 `docker-compose.yml` 与 `config/config.yaml`，所有新增文件收口在 `<ST目录>/agy-bridge/`，插件以**只读**方式挂载进容器；
- **宿主机无 Node.js 也没关系**：脚本会自动用临时 `node:24-bookworm-slim` 容器就地编译 `dist/`；
- `--init-st` 仅在「连官方 SillyTavern 都没有」时使用；已有容器**不要**加，否则会另起新酒馆。

**全新官方 SillyTavern 1.19+ 的访问控制（重要，不得擅自关闭）：**

- 1.19+ 默认 `whitelistMode: true`；
- 若宿主机浏览器被 **403** 拦截：**指引用户**去 `config/config.yaml` 的 `whitelist` 里加入自己的访问来源（或自行开启 `basicAuthMode: true` 并设密码）；
- **Agent 未经用户明确确认，不得擅自关闭 `whitelistMode` / `basicAuthMode`**（M5）。

---

### 2.4 兜底：一键脚本不存在或执行失败

若仓库当前分支缺少 `scripts/setup-windows.ps1` / `scripts/setup-linux.sh`，**不要自己造脚本**，改用官方安装器：

```bash
# 通用：构建后部署插件到 ~/.gemini/config/plugins/
npm install
npm run build
node scripts/install.mjs
```

Docker 场景的兜底同理，仍以 `scripts/docker-setup.sh` 为准（它**已经存在**）。
连续失败 2 次以上：停止重试，把**完整报错原文**交给人类，并说明卡在哪一步。

---

## 3. 安装后必做自检清单（全部 PASS 才算完成）

### 3.1 Windows（桌面端 / 纯 CLI）

**`-Mode desktop`（桌面端部署）：**

```powershell
agy plugin validate $HOME\.gemini\config\plugins\antigravity-tavern-plugin
```

- [ ] 命令退出码为 `0`，输出**通过 / ok**（若提示 hooks 数量，属于正常）
- [ ] 脚本已打印酒馆访问地址并生成桌面快捷方式

**`-Mode cli`（Antigravity CLI + 独立酒馆，不部署桌面端全局插件目录）：**

```powershell
agy --version
Test-Path "$HOME\Desktop\启动酒馆.bat"
```

- [ ] `agy --version` 正常输出版本号
- [ ] 已生成 `启动酒馆.bat` 且脚本输出中已给出 `http://127.0.0.1:<port>/` 访问地址

### 3.2 Linux / 无头（headless / systemd）

```bash
# 1) 端口就绪（把 <st-port> 换成实际端口，缺省由脚本挑选）
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<st-port>/

# 2) 插件健康探针：必须返回 ok: true
curl -fsS http://127.0.0.1:<st-port>/api/plugins/agy-tavern-bridge/health
```

- [ ] 第 1 条返回 `200`
- [ ] 第 2 条 JSON 中 `"ok": true`
- [ ] **不打印**任何密钥 / 凭据字段（M3）；只确认 `ok` 与 `engineMode`

### 3.3 Docker / NAS

```bash
# 健康探针（容器内回环，端口与 --st-port 一致；缺省 8000）
docker exec <container> curl -fsS http://127.0.0.1:8000/api/plugins/agy-tavern-bridge/health

# CLI 就位
docker exec <container> agy --version

# 容器内无 curl 时的兜底（官方镜像自带 node）
docker exec <container> node -e "fetch('http://127.0.0.1:8000/api/plugins/agy-tavern-bridge/health').then(r=>r.text()).then(t=>console.log(t))"
```

- [ ] 健康探针返回 `"ok": true`
- [ ] `agy --version` 成功打印版本号
- [ ] 宿主机浏览器能打开酒馆（若 403，按 2.3 的访问控制指引处理，**不要**擅自改配置）

### 3.4 自检失败时的处置

| 现象 | 正确动作 | 禁止动作 |
| :--- | :--- | :--- |
| `agy` 命令不存在 | 按场景补装 CLI，重开终端，再验 | 伪造一个 `agy` 别名 |
| 健康探针 404 | 插件未加载，重启酒馆 / 重跑安装脚本 | 改 ST 源码或手写插件目录 |
| 健康探针 403 / 401 | 按 2.3 / 4 的访问控制指引交给人类 | 关闭 `whitelistMode` / `basicAuthMode` |
| 端口不通 | 检查进程与监听地址（`ss -lntp` / `Get-NetTCPConnection`） | 关闭防火墙 |
| 任何报错 | 贴完整报错给人类 | 反复重试、静默吞错 |

---

## 4. 交付给人类的最终汇报（模板）

自检通过后，向用户输出以下信息即可结束：

```text
安装完成 ✅

访问地址：<脚本打印的酒馆地址>
（如为局域网部署，请在本机浏览器打开；远程访问请确认已开启访问控制）

首次使用只需 1 步：
打开酒馆 → 右上角「控制中心」→ 点击「网页登录」→ 用你本人的 Google 账号完成授权。

说明：
- 插件默认开启 ACP 模式（由官方 `agy` CLI 独立维持登录态，与 Antigravity 桌面端登录态隔离，因此就算在桌面端侧边栏里首次使用也需点一次「网页登录」授权，授权后会持久保存；桌面端安全模式目前为 WIP 暂时搁置，日常请保持默认 ACP 模式）。
- 接口已自动填好并自动连接，登录成功后 API 会自动变绿灯，无需手动点 Connect。
- 如果新账号遇到「资格核验」提示，按浏览器页面指引完成验证，
  或换一个可用的个人账号再登录。
- 全程请保持单账号个人使用。
```

> **Agent 到此必须停止**：不要点「网页登录」、不要代填账号密码、不要读登录回调里的 token。
> 授权是**人类本人**在浏览器里完成的事（M4）。

---

## 5. 快速参考：命令与边界一览

| 场景 | 安装命令 | 自检命令 | 关键坑 |
| :--- | :--- | :--- | :--- |
| Windows 桌面 | `powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -Mode desktop -NonInteractive` | `agy plugin validate $HOME\.gemini\config\plugins\antigravity-tavern-plugin` | 桌面端不带 CLI，需先装 `agy` |
| Windows CLI | `powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -Mode cli -NonInteractive` | `agy --version` + 确认生成 `启动酒馆.bat` | PowerShell 5.1 Restricted 策略 |
| Linux 无头 | `bash scripts/setup-linux.sh --mode headless --non-interactive` | `curl .../health` → `ok: true` | 装完 `agy` 要补 PATH |
| Linux systemd | `bash scripts/setup-linux.sh --mode systemd --non-interactive` | `curl .../health` → `ok: true` | 别写用户的 `.bashrc` |
| 接入已有酒馆 | `bash scripts/setup-linux.sh --mode external --st-root <路径> --non-interactive` | `curl .../health` → `ok: true` | 不要重装 ST |
| Docker / NAS | `bash scripts/docker-setup.sh enable --non-interactive` | `docker exec <c> curl .../health` | 1.19+ 默认 `whitelistMode: true` |
| Docker 全新裸机 | `bash scripts/docker-setup.sh enable --init-st --non-interactive` | 同上 + `agy --version` | 已有容器别加 `--init-st` |

**边界速记（违反任意一条即任务失败）：**

1. 不碰 `~/.gemini/config/config.json`、不碰其他插件目录；
2. 不碰 ST 源码、不碰用户 `docker-compose.yml` 与 `config/config.yaml`；
3. 不读、不打印凭据 / CSRF / `bridgeSecret`；
4. 不替用户登录；
5. 不擅自关闭安全开关；
6. 不删除、不覆盖用户数据。
