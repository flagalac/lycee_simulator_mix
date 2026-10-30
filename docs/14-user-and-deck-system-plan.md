# 14 · 用户系统 + 卡组库方案（轻量 → MySQL）

> 状态：**Phase 1（JsonFileStore）已交付**（2026-10-31）；**Phase 2（MysqlStore + 建表 + 回填）已交付并实测**（2026-10-31，见 §11.7）。
> 默认后端仍是 `json`（仓库零依赖可跑）；切 MySQL 只需改 `config.php` 的 `STORE_BACKEND` 或给进程设 `LYCEE_STORE_BACKEND=mysql`。
> 目标：在不破坏现有「房间 = JSON + flock」模型的前提下，引入**轻度用户系统**与**服务端卡组库（含公开 / 复制）**，
> 并用一层**存储抽象**把「现在轻量化、后期迁 MySQL」的改造成本压到最小。
> 实际落地的接口与字段以 **§10（已冻结契约）** 为准，§2/§4 是设计初稿（字段名以 §10 覆盖）。

---

## 0. 需求落点（来自 Master 2026-10-30）

1. 放宽原「无 DB 部署」铁律 —— 允许引入数据库。
2. 先做**轻量化方案**，后期**计划部署到 MySQL**。
3. 用户系统**轻度实现**：保存账号、加密后的密码、昵称。
4. 卡组支持**公开**：别的玩家可以浏览公开卡组库，并把任意公开卡组**复制一份**进自己的库。

---

## 1. 核心设计原则

- **存储抽象是地基**：所有「账号 / 卡组 / 会话」读写只经过一个 `DataStore` 接口。
  现在用文件实现，后期用 MySQL 实现，**业务代码（api.php / 前端）一行不改**，只翻一个配置开关。
- **rooms 不动**：对局状态仍然是 `server/rooms/{RID}.json` + `flock`，属于「临时状态」，不进 DB。
  **只有「持久用户资产」（账号 + 卡组）进存储层**。这样迁移爆炸面最小，也保留 `php -S` 零配置启动。
- **复用三条铁律**：`act` 走 query（新增 `act=user` / `act=deck`）；成功响应「无 `err`」；
  私密区仍在 `sanitize()`（账号/卡组都不走房间 state，所以不涉及 PRIVATE_ZONES）。
- **密码绝不落明文**：`password_hash()`（bcrypt）+ `password_verify()`。

---

## 2. 存储抽象（DataStore 接口）

新增 `server/store.php`，定义接口 + 两种实现：

```php
interface DataStore {
    // 用户
    public function createUser(array $u): array;        // $u: username, pass_hash, nick
    public function getUserByName(string $name): ?array;
    public function getUserById(string $uid): ?array;
    public function updateUser(string $uid, array $patch): void;

    // 卡组
    public function createDeck(array $d): array;        // owner_uid,name,cards[],visibility,forked_from
    public function getDeck(string $id): ?array;
    public function updateDeck(string $id, array $patch): void;
    public function deleteDeck(string $id): void;
    public function listUserDecks(string $uid): array;  // 含 private + 该用户自己的 public
    public function listPublicDecks(int $limit): array;  // visibility='public'，按 copy_count 降序
    public function incrementCopyCount(string $id): void;

    // 会话（全局登录态，独立于房间 seat token）
    public function createSession(string $uid): string;  // 返回 token
    public function getSession(string $token): ?array;   // ['uid'=>, 'expire'=>]
    public function deleteSession(string $token): void;
}
```

### Phase 1 实现：`JsonFileStore`（轻量，零新依赖）

目录布局（落在 `server/store_data/`，该目录已被 `.gitignore` 排除 + router 白名单挡住，防泄露）：

```
server/store_data/
  users/      <uid>.json          // {uid,username,pass_hash,nick,created_at}
  users_idx/  <username_lower>.txt// 内容 = uid（用户名→uid 反向索引）
  decks/      <deckId>.json       // 见 §3 Deck 模型
  sessions/   <token>.json        // {uid, expire}
```

- 每个文件用 `flock(LOCK_EX)` 读写（复用现有房间那套手法），**用户名唯一性靠 `users_idx/` 抢占式创建**实现。
- `listPublicDecks` 扫描 `decks/` 目录过滤 `visibility=public` —— 小项目（千级以内）完全无碍；后期 MySQL 用 `WHERE` 解决。

### Phase 2 实现：`MysqlStore`（后期）

实现同一接口，DDL 见 §7。切换：`server/config.php` 里 `STORE_BACKEND = 'json' | 'mysql'`。
`api.php` 启动时 `Store = STORE_BACKEND==='mysql' ? new MysqlStore() : new JsonFileStore()`。

> 备选中间方案：**SQLite**（PDO，`server/store_data/app.sqlite`）。
> 也是文件、无独立服务，但已是真关系库，迁 MySQL 的 SQL 改动更小。
> 若 Master 想「现在就接近关系库语义」，可用 SQLite 替代 JsonFileStore 作为 Phase 1；接口完全一致，互不影响。
> **默认推荐 JsonFileStore**（最贴合现有「纯 PHP 标准库 + php -S」血统，零扩展依赖）。

---

## 3. 数据模型

### User
| 字段 | 类型 | 说明 |
|---|---|---|
| `uid` | string | 形如 `U` + 12 位 base32（复用 `rid()` 思路，保证文件名安全） |
| `username` | string | **唯一**，登录名，小写归一后存 |
| `pass_hash` | string | `password_hash($pw, PASSWORD_DEFAULT)` 结果，绝不明文 |
| `nick` | string | 昵称（展示用，可改，可重复） |
| `created_at` | int | 时间戳 |

### Deck
| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `D` + base32 |
| `owner_uid` | string | 所属用户 |
| `name` | string | 卡组名（≤24 字，沿用构筑器限制） |
| `cards` | string[] | 卡号数组（**复用现有 `validCardId()` 白名单校验**，防 XSS） |
| `visibility` | enum | `'private'` \| `'public'` |
| `forked_from` | string\|null | 复制来源 deck id（血缘追踪，首版可仅展示「副本」标记） |
| `copy_count` | int | 被复制次数（公开库排序用） |
| `created_at` / `updated_at` | int | 时间戳 |

### Session
| 字段 | 类型 | 说明 |
|---|---|---|
| `token` | string | 全局登录凭证（32+ 随机字节 hex） |
| `uid` | string | 关联用户 |
| `expire` | int | 过期时间戳（默认 30 天，可续） |

---

## 4. API 契约（新增 `act`，全部走 query）

沿用现有 `fail()/body()` 模式。所有写操作需带 `token`（全局登录态，由 `getSession` 反查 `uid`）。

### `act=user`
| op | 入参 | 成功返回 | 说明 |
|---|---|---|---|
| `register` | `username, password, nick` | `{ok:true, token, uid, nick}` | 用户名占用 / 格式不符 → `fail` |
| `login` | `username, password` | `{ok:true, token, uid, nick}` | 密码错 → `fail('用户名或密码错误')`（不区分，防枚举） |
| `logout` | `token` | `{ok:true}` | 删 session |
| `me` | `token` | `{ok:true, uid, username, nick}` | 取当前身份 |

### `act=deck`
| op | 入参 | 成功返回 | 说明 |
|---|---|---|---|
| `mine` | `token` | `{ok:true, decks:[...]}` | 当前用户全部卡组 |
| `browse` | （可选 `q`） | `{ok:true, decks:[公开库列表]}` | 公开卡组库，`copy_count` 降序 |
| `detail` | `id` | `{ok:true, deck}` | 任意公开 deck 或自己的 deck；他人 private → `fail` |
| `create` | `token, name, cards[], visibility` | `{ok:true, id}` | 建卡组 |
| `update` | `token, id, name?, cards?, visibility?` | `{ok:true}` | 仅 owner 可改 |
| `delete` | `token, id` | `{ok:true}` | 仅 owner 可删 |
| `publish` / `unpublish` | `token, id` | `{ok:true}` | 切换 visibility |
| `copy` | `token, id` | `{ok:true, newId}` | **核心**：复制公开（或自己）卡组 → 新 private deck，`forked_from=源id`，源 `copy_count++` |

### 与房间 / 构筑器整合
- 现有 `act=op&op=init`（`op.cards` 装牌堆）**完全不变**。
- 前端「装载卡组」从「读 localStorage」改为「读 `act=deck` 返回的 cards 数组」再发起 `init`。
- **localStorage 降级为离线缓存**：登录态下优先服务端；未登录仍可本地构筑（保持现有体验）。
- 公开库 `copy` 后，副本进「我的卡组」，玩家可改名 / 改卡后再 `publish` 形成社区循环。

---

## 5. 安全要点（继承并扩展现有纪律）

- 密码：`password_hash` / `password_verify`，**任何响应都不回显 `pass_hash`**。
- `store_data/` 加进 `.gitignore` + 已被 `router.php` 白名单挡在 `/web/` 与 `/server/api.php` 之外（目录名不在白名单，403）。
- 卡号数组入库前过 `validCardId()`（现有 SEC-1 白名单），杜绝存储型 XSS。
- 登录失败统一文案，不暴露「用户名不存在」还是「密码错」，防账号枚举。
- `token` 用 `random_bytes(32)` hex，不绑定 IP（方便移动端），但 `expire` 兜底。
- 房间 seat token 与全局 user token **两套并存、互不替换**：user token 管「你是谁」，seat token 管「这个房间你坐哪」。装载卡组时由 user token 鉴权 deck 归属，再发 init。

---

## 6. 前端改动（web/）

1. **登录 / 注册弹窗**：`index.html` 新增模态；`app.js` 加 `auth` 模块（register/login/logout/me），token 存 `localStorage['lycee_mix_user']`（独立键，不与房间 SESSKEY 混淆）。
2. **卡组库 Tab**：构筑器内新增「我的卡组（服务端）」+「公开卡组库」两个列表；公开库每行带「复制」按钮（调 `act=deck&op=copy`）。
3. **装载卡组**：从服务端 `mine` / `copy` 拿到的卡组 → 取 `cards` → 走现有 `init`。
4. **离线兼容**：未登录时退回 localStorage 构筑（现状不变）。

---

## 7. Phase 2 · MySQL 迁移

只新增 `server/store.php` 里的 `MysqlStore`，DDL 如下（与 Phase 1 字段一一对应）：

```sql
CREATE TABLE users (
  uid        CHAR(13)     PRIMARY KEY,
  username   VARCHAR(64)  NOT NULL UNIQUE,
  pass_hash  VARCHAR(255) NOT NULL,
  nick       VARCHAR(24)  NOT NULL DEFAULT '',
  created_at INT          NOT NULL
);
CREATE TABLE decks (
  id          CHAR(13)     PRIMARY KEY,
  owner_uid   CHAR(13)     NOT NULL,
  name        VARCHAR(24)  NOT NULL,
  cards       JSON         NOT NULL,            -- MySQL 5.7+/8 原生 JSON
  visibility  ENUM('private','public') NOT NULL DEFAULT 'private',
  forked_from CHAR(13)     NULL,
  copy_count  INT          NOT NULL DEFAULT 0,
  created_at  INT          NOT NULL,
  updated_at  INT          NOT NULL,
  INDEX (owner_uid),
  INDEX (visibility, copy_count)
);
CREATE TABLE sessions (
  token   CHAR(64) PRIMARY KEY,
  uid     CHAR(13) NOT NULL,
  expire  INT      NOT NULL,
  INDEX (uid)
);
```

- `cards` 在 MySQL 用 `JSON` 列（或 `TEXT` 存 JSON 串，兼容性更好）；Phase 1 的 `JsonFileStore` 同样以 JSON 字符串落盘，**序列化格式天然一致**，回填脚本几乎是「逐文件 INSERT」。
- 切换：改 `config.php` 的 `STORE_BACKEND='mysql'` + 填 `PDO_DSN/USER/PASS`，业务层零改动。
- 回填：一次性脚本 `tools/backfill_to_mysql.php`，遍历 `store_data/` 写入对应表。

---

## 8. 实施步骤（分阶段任务，待拍板）

**Phase 1（轻量，JsonFileStore）**
1. `server/store.php`：`DataStore` 接口 + `JsonFileStore` + `config.php` 开关。
2. `server/api.php`：接入 `act=user`（register/login/logout/me）+ `act=deck`（mine/browse/detail/create/update/delete/publish/unpublish/copy）。
3. `.gitignore` 追加 `server/store_data/`，确认 `router.php` 白名单已挡住。
4. 前端 `auth` 模块 + 登录注册弹窗 + 卡组库 Tab + 复制按钮；`init` 改用服务端卡组。
5. 测试：`tools/e2e_check.js` 增补用户/卡组用例（注册→建组→publish→他人 copy→装载 init）。

**Phase 2（MySQL）**
6. `MysqlStore` 实现 + DDL 建表。
7. `tools/backfill_to_mysql.php` 回填。
8. 切 `STORE_BACKEND='mysql'`，e2e 复跑全绿。

---

## 9. 风险 / 注意

- ⚠️ **用户名唯一性**：JsonFileStore 靠 `users_idx/` 抢占式 `fopen('x')` 实现，并发注册需 `flock` 保序；MySQL 靠 `UNIQUE` 约束兜底。
- ⚠️ **公开库扫描成本**：Phase 1 是目录遍历，卡组过万再考虑加索引文件；Phase 2 直接 `WHERE visibility='public'` 无此问题。
- ✅ **rooms 模型零改动**：对局临时态仍 JSON+flock，不进存储层，迁移风险隔离。
- ✅ **向后兼容**：未登录用户构筑/对局体验与现状完全一致（localStorage 兜底）。

---

## 10. Phase 1 实施契约（**已冻结，2026-10-31**）

服务端已按本节实现完毕（`server/config.php` / `server/store.php` / `server/api.php`），
前端两个模块（`web/auth.js` / `web/decklib.js`）按本节对接，**任何字段名不符都是 bug**。

### 10.1 服务端实际形态

| 项 | 落地 |
|---|---|
| 配置文件 | `server/config.php`：`STORE_BACKEND` / `STORE_DIR` / `SESSION_TTL` / `DECK_MAX_CARDS=200` / `DECK_MAX_PER_USER=60` |
| 存储实现 | `server/store.php`：`interface DataStore` + `class JsonFileStore` + 工厂 `store()` |
| 数据目录 | `server/store_data/{users,users_idx,decks,sessions}`，已进 `.gitignore`，`router.php` 白名单已挡（实测 403） |
| 路由 | `?act=user&op=...` / `?act=deck&op=...`；**act 与 op 都走 query**，其余参数走 POST body |
| 成功响应 | 无 `err` 字段（返回 `ok:true` + 数据）｜失败：`{ok:false, err:"中文原因"}`（401/404/409 带状态码） |
| 会话 token | `random_bytes(32)` 的 64 位 hex，存 `sessions/<token>.json`，30 天过期 |

### 10.2 `act=user` 的 op

| op | 入参（body） | 成功返回 |
|---|---|---|
| `register` | `username`（3-20，`[a-z0-9_-]`，大小写归一）`password`（6-72 字节）`nick`（≤24，可空=用户名） | `{ok,token,uid,username,nick}` |
| `login` | `username,password` | 同上；失败统一「用户名或密码错误」 |
| `logout` | `token` | `{ok:true}`（幂等） |
| `me` | `token` | `{ok,uid,username,nick}` |
| `rename` | `token,nick` | `{ok,nick}` |

### 10.3 `act=deck` 的 op

| op | 入参 | 返回 |
|---|---|---|
| `browse` | 可选 query `q` | `{ok,decks:[view]}`（只含 public，`copy_count` 降序） |
| `detail` | query `id` + 可选 body `token` | `{ok,deck:view}`；他人私有 → 404「卡组不存在」 |
| `mine` | `token` | `{ok,decks:[view]}` |
| `create` | `token,name,cards[],visibility` | `{ok,id,deck}` |
| `update` | `token,id,name?,cards?,visibility?` | `{ok,deck}` |
| `delete` | `token,id` | `{ok}` |
| `publish` / `unpublish` | `token,id` | `{ok,id,visibility}` |
| `copy` | `token,id` | `{ok,id,deck}`（新私有副本，源 `copy_count++`，`forked_from=源id`） |

`view` 结构（**服务端已剔除 `owner_uid`**，只给 `owner` 昵称）：

```js
{ id, name, cards:[cid], count, visibility:'private'|'public',
  copy_count, forked_from, updated_at, mine:boolean, owner:nick }
```

### 10.4 前端模块契约

`web/auth.js`（IIFE，暴露 `window.LyceeAuth`）：

```js
LyceeAuth.token()      // => '64hex' | ''
LyceeAuth.user()       // => {uid,username,nick} | null
LyceeAuth.isLoggedIn() // => boolean
LyceeAuth.open()       // 打开 #authOverlay（登录/注册）
LyceeAuth.require()    // => Promise<boolean>  未登录则弹窗；登录成功 true，取消 false
LyceeAuth.logout()     // => Promise
LyceeAuth.onChange(fn) // 登录态变化回调（参数同 user()），返回取消订阅函数
LyceeAuth.api(act, op, body, query)  // => Promise<json>，自动注入 token，失败 throw new Error(err)
```

- 存储键：`localStorage['lycee_mix_user']`（**独立于**房间会话 `lycee_mix_session`，两者不可混用）。
- 账号区文案锚点：`#authState` / `#btnAuthLogin` / `#btnAuthLogout`。

`web/decklib.js`（IIFE，暴露 `window.LyceeDeckLib`）：

```js
LyceeDeckLib.open()          // 打开 #deckLibOverlay；未登录先 LyceeAuth.require()
LyceeDeckLib.refresh()       // 重新拉取当前 Tab 列表
```

- 入口按钮：`#btnDeckLib`（构筑器）、`#btnDeckLib2`（对局内构筑浮层）。
- 装载：调 `LyceeApp.setDeckIntoBuilder(cards)`；保存当前构筑：`LyceeApp.getDeck()`。
- 提示统一走 `LyceeApp.toast(msg)`，不要再造第二套 toast。

### 10.5 已实测（curl 冒烟）

注册/重名拒绝/错密码与不存在用户同文案/建私有组/他人看私有→404/他人复制私有→拒/
publish/访客 browse 可见/copy 后 `copy_count=1`/非法卡号（XSS 载荷）被拒/未登录 401/
落盘无明文密码/`/server/store_data/**` 与 `/server/store.php` 均 403。

---

## 11. Phase 2 实施契约（**已冻结，2026-10-31**）

Phase 2 = `MysqlStore` + 建表 + 回填。三个代理并行，**本节的函数签名 / 行为清单 / 文件域就是边界**，
任何一处不符都算 bug。业务代码（api.php 的 act 分发、前端、对局状态机）**不允许出现任何 MySQL 细节**。

### 11.1 本机 MySQL 实况（已实测连通）

| 项 | 值 |
|---|---|
| 实例 | `127.0.0.1:3306` = **MySQL 5.7.31**（WAMP 的 `wampmysqld64`），`root` / 空密码 |
| 旁路实例 | `127.0.0.1:3307` = MariaDB 10.4.13 —— **不要用**（两套 SQL 方言差异会把问题藏起来） |
| PHP | 7.4.9，已启用 `pdo_mysql` / `mysqli` / `pdo_sqlite` |
| 生产库名 | `lycee` |
| 测试库名 | `lycee_test`（conformance 专用，允许随时 `DROP` / `TRUNCATE`） |
| 字符集 | `utf8mb4` / `utf8mb4_unicode_ci`（昵称和卡组名会是中文） |

### 11.2 `server/config.php` 新增（A 实现，B/C 只读依赖）

```php
function cfg_store_backend(): string;   // env LYCEE_STORE_BACKEND > const STORE_BACKEND
function cfg_mysql_dsn(): string;       // env LYCEE_MYSQL_DSN   > const MYSQL_DSN
function cfg_mysql_user(): string;      // env LYCEE_MYSQL_USER  > const MYSQL_USER
function cfg_mysql_pass(): string;      // env LYCEE_MYSQL_PASS  > const MYSQL_PASS
```

- **只有 `json` / `mysql` 两个合法值**，其它值抛 `RuntimeException`。
  不允许「不认识就静默退回 json」—— 静默退回会让「我已经切到 MySQL 了」变成假象，
  与 Phase 1「选了 mysql 但没实现就明确报错」是同一条纪律。
- 仓库里提交的 `STORE_BACKEND` **仍然是 `'json'`**：默认行为必须保持零依赖可跑。
  切 MySQL 靠环境变量（测试/临时验证）或改这一行（正式部署）。
- 环境变量存在的意义：8642 端口的 php 服务器是托管进程，**改不了它的 env**；
  但 `php -S 127.0.0.1:8643` 和所有 CLI 脚本都能带 env 跑 MySQL 分支，不必改仓库里的默认配置。

### 11.3 `server/store.php` 新增

```php
class MysqlStore implements DataStore {
    public function __construct(string $dsn, string $user = '', string $pass = '', string $prefix = '');
}
/** 'json' | 'mysql'；**不缓存**，供测试/运维脚本按需取用 */
function store_for(string $backend): DataStore;
/** 缓存单例；后端由 cfg_store_backend() 决定。api.php 只认这个入口 */
function store(): DataStore;
```

- 构造即建连：`PDO::ATTR_ERRMODE = ERRMODE_EXCEPTION`、`ATTR_EMULATE_PREPARES = false`（真预处理，别让驱动自己拼串）。
- 连不上 / 表不存在 → 抛 `RuntimeException`，消息以 **`存储后端不可用`** 开头。
  `api.php` 的 `act=user|deck` 段落必须捕获它并 `fail(..., 503)` ——
  否则 PDO 异常会变成 PHP 致命错误，前端收到的是 500 + HTML 报错页，`JSON.parse` 直接炸。
- `$prefix` 只用于表名前缀（测试库借用同一实例时隔离用），默认空串，DDL 表名不加引号前缀。

### 11.4 语义等价清单（conformance 逐条对撞 `JsonFileStore` vs `MysqlStore`）

| # | 行为 |
|---|---|
| 1 | `createUser` 返回 `uid` 形如 `U` + 12 位基32（字符表 `23456789ABCDEFGHJKMNPQRSTUVWXYZ`），`username` 已小写，`nick`/`pass_hash`/`created_at` 落库 |
| 2 | 同名（含大小写变体）再注册 → `RuntimeException('USERNAME_TAKEN')` |
| 3 | `getUserByName` 大小写不敏感；非法名（`../x`、`<script>`、长度<3）→ `null` 而不是抛错 |
| 4 | `getUserById` 非法 uid（`../`、空串、前缀错）→ `null` 而不是抛错 |
| 5 | `updateUser` 只认 `nick`；试图改 `username`/`pass_hash`/`uid` 一律无效 |
| 6 | `createSession` 返回 64 位小写 hex；`getSession` 回 `uid` + `expire`；伪造/不存在 token → `null` |
| 7 | 会话过期（`expire` 拨到过去）→ `getSession` 返 `null`（MySQL 侧不必真删，但**再查仍必须是 null**） |
| 8 | `deleteSession` 幂等（删不存在的 token 不抛错） |
| 9 | `createDeck` 返回 `id` 形如 `D`+12、`created_at`/`updated_at`；`cards` **保序**（不是集合） |
| 10 | `getDeck` 非法 id / 不存在 → `null` |
| 11 | `updateDeck` 可改 `name`/`cards`/`visibility`，忽略 `owner_uid`/`id`/`copy_count`；`updated_at` 前进 |
| 12 | `deleteDeck` 后再 `getDeck` → `null`；重复删不抛错 |
| 13 | `listUserDecks` 只含本人，按 `updated_at` **降序** |
| 14 | `listPublicDecks` 只含 `public`；`copy_count` 降序、同分再按 `updated_at` 降序；`q` 大小写不敏感子串匹配；`limit` 生效 |
| 15 | `incrementCopyCount` 累加；`countUserDecks` 只数本人 |

⚠️ 对撞脚本**不要制造 `updated_at` 并列**（PHP 7.4 的 `usort` 不稳定，两边并列时的顺序本来就可以不同）。
比较顺序类断言时要么让时间戳错开，要么只比较集合。

### 11.5 DDL 与运维脚本（A 负责）

- `tools/install_mysql.php [--db=lycee] [--drop] [--dsn=] [--user=] [--pass=]`
  **幂等**：`CREATE DATABASE IF NOT EXISTS` + `CREATE TABLE IF NOT EXISTS`；`--drop` 才 DROP（默认绝不删数据）。
  表结构以 §7 的 DDL 为准，只加三处工程细节：`uid`/`token` 用 `CHARACTER SET ascii COLLATE ascii_bin`
  （uuid/十六进制 token 不需要 unicode 排序，ascii_bin 才是精确比较）、`cards` 用 `JSON` 列、
  每张表显式 `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`。
- `tools/backfill_to_mysql.php [--from=server/store_data] [--dry-run]`
  **幂等 upsert**（`INSERT ... ON DUPLICATE KEY UPDATE`），重复跑不产生重复行；
  `--dry-run` 只统计不写。回填要能容忍坏文件（跳过并计数，不整批失败）。

### 11.6 文件域（并行边界，越界即视为破坏别人的工作）

| 代理 | 独占文件 |
|---|---|
| **A · 存储后端** | `server/config.php`、`server/store.php`、`server/api.php`、`tools/install_mysql.php`、`tools/backfill_to_mysql.php` |
| **B · 等价验收** | `tools/store_conformance.php`（新建，唯一可写文件） |
| **C · 界面收口** | `web/rules.js`、`web/extras.js`、`web/decklib.js`、`web/style.css`、`tools/ui_flow_check.js` |

公共禁区（谁都别碰）：`web/app.js`、`web/auth.js`、`web/index.html`、`tools/e2e_check.js`、
`server/rooms/*`、`server/store_data/*`、`tools/rooms_gc.php`。

测试分工也说清楚：**A 只跑 `php -l`**，**B 只跑 `php tools/store_conformance.php`**，
**C 只跑 `node --check` + `node tools/ui_flow_check.js`**。
`tools/e2e_check.js` 由主控在三个代理全部收工后统一跑 —— 并行期跑它必假红。

### 11.7 Phase 2 已实测（2026-10-31）

| 验证 | 结果 |
|---|---|
| `php tools/install_mysql.php --db=lycee_test` / `--db=lycee` | 建库建表成功；**二次运行**报「已存在且结构一致，跳过」；只给 `--drop` 不给 `--db` → 拒绝执行（exit 2） |
| `php tools/store_conformance.php` | **ALL PASS (94 checks)**，8s；覆盖 §11.4 全部 15 条 + 回填幂等（连跑两遍不翻倍） |
| **真实 HTTP** `php -S 127.0.0.1:8643`（env 指定 mysql）| 注册 → 建组 → 访客 browse 全通；`cards` 顺序 `["CH-0002","CH-0001","CH-0002"]` 原样往返、中文卡组名/昵称正常、响应无 `owner_uid` |
| 后端不可用（DSN 指向 `port=3399`）| `act=user` / `act=deck` 一律 **503 + JSON**「存储服务暂时不可用」，不含 DSN/表名；`act=list` 等房间接口 **200 正常**（对局状态不走存储层，故障被隔离） |
| `tools/e2e_check.js` | **210/210**（连跑 2 轮）—— 证明 `api.php` 加容错层后 JSON 后端零回归 |
| `tools/ui_flow_check.js` | **107/107**（新增 L-U31 回合条幂等 / L-U32 卡组库张数与配额 / L-U33 错误态保留列表） |

两边**允许**的差异（§11.4 已声明，conformance 归一化后比较）：`cards` 元素类型（MySQL 走 JSON 列后 `strval`）、
`createDeck` 返回值是否回显未知键、`getSession` 有没有 `created_at`（sessions 表无此列）、
`created_at` 秒级 ±1~2s 漂移。

**已知隐患（登记，未修）**：超长昵称/卡组名（>24）在 MySQL 侧触发 SQLSTATE `22001`，会被 `MysqlStore::run()`
当成「存储后端不可用」→ 503，而文件后端照收。当前 `api.php` 用 `mb_strlen > 24` 拦死，业务不可达；
**哪天放宽列宽或校验，这里会先把「数据太长」误报成「后端挂了」**。
