# dsh-write-tool-switch

切换 DeepSeek Harness 中的 Agent 使用哪一套文件写入工具。

默认是 Harness 自带的 `write` 和 `edit`。另一套是 `write_safe` 和 `edit_safe`，
参数相同、做的事相同，只有一处不同：**直接改写原文件**，而不是先生成临时文件再改名覆盖。

## 原地写解决了什么

Harness 发布一次写入的方式，是在目标文件旁边创建一个临时文件，然后改名覆盖。

```
目标目录/          .a.ts.<pid>.<uuid>.tmpdir/     改名覆盖
   └ a.ts    ←→           └ a.ts.tmp            →  a.ts（新文件）
```

这是正确的默认行为：写到一半崩溃也不会留下半个文件。但在**有进程盯着这棵树**的机器上，
它会带来代价——监听器会看到全过程。在 Windows 上，监听器试图去监听那个临时文件往往做不到，
于是监听器进程自己死掉：

```
Error: EBUSY: resource busy or locked,
       watch '...src\api\.scheduling.ts.42188...tmpdir\scheduling.ts.tmp'
```

原地写既没有临时文件，也没有改名：监听器只会收到一次 `change`，文件标识保持不变。

| | 内置（原子写） | 插件（原地写） |
|---|---|---|
| 监听事件 | `rename, rename, change` | `change` |
| 文件标识 | 被替换 | 保持不变 |
| 源码树里的临时文件 | 有 | 没有 |
| 写到一半崩溃 | 自动恢复 | 拒绝写入，不会留下半个文件 |

**什么时候值得打开**：有进程在盯着你的源码目录时——`nest start --watch`、`tsc --watch`、
Vite、webpack、nodemon、`ts-node-dev`，或者会随文件变化重建索引的编辑器。
其余情况下这就是普通改代码，内置工具本来就是对的。

## 安装

```sh
dsh plugin --profile <配置名> add dsh-write-tool-switch
```

装完重启一次 Harness。插件行由包自带的 patch 提供，设置页出现在 **设置 → 写工具**。

新装默认就是**插件模式**。随时可以切回原生；切换立即生效，重启后仍然记得。

## 两个工具做什么

### `write_safe` —— `file_path`、`content`

写入完整文件，父目录不存在会自动创建。原本有 UTF-8 BOM 的文件会保留 BOM——即使模型没有发送它，而且不会变成两个。

### `edit_safe` —— `file_path`、`old_string`、`new_string`、`replace_all`

查找并替换字面文本。匹配刻意放宽，按这个顺序尝试：

1. **精确匹配**——在 LF 视图上比较，所以模型发送 `\n`、文件是 CRLF 也能匹配
2. **排版折叠**——弯引号、长破折号、不换行空格与对应的 ASCII 字符视为相同
3. **逐行去尾随空白**——行尾空格和缩进差异不再阻断匹配

未改动的部分保留原有换行符，插入的行沿用被替换行的换行符。
默认要求查找文本唯一；出现第二处匹配会失败，除非 `replace_all` 为真。
找不到时会列出最接近的原始行和行号，下一次尝试不必重新读文件。

两个工具都会返回做了什么——路径、字节数、行数、diff——不用打开文件就能核对。

## 安全性

- **回读校验**。写完之后再读一次文件，逐字节比对。没落到磁盘的写入会报错，而不是报成功；
  读不出来不算错误（写入已经落地）。
- **版本围栏**。写入携带读取那一刻的文件状态（设备、inode、大小、纳秒级 mtime 与 ctime）。
  期间文件被别人改过，就不写，而是重读重算（最多 3 次），不会丢弃更新的版本。
- **按路径串行**。读取、匹配、发布在同一把路径锁内完成，两次并发调用不会交错。
- **回退而不是失败**。文件被其他进程占用时报告 busy，改用 Harness 的原子写发布——那条路永远可用。

## 已知限制

- **不保留 Windows 只读属性**。Node 读不到这个属性（只读文件的 `stat().mode` 仍是 `0o666`，
  `open('r+')` 也能打开），所以只读文件可以被覆盖。回读校验仍能拦住没写成功的情况。
- **已经死掉的监听器不会自己复活**。插件能防止它死，但不能把装插件之前就停掉的监听进程拉起来。
- **不运行格式化器**。模型写了什么，磁盘上就是什么。
- **原地写是插件自己的代码**。它绕过了 Harness 的每目标锁与版本令牌，所以本插件重新实现了
  等价的围栏与校验。

## 配置

插件行的 `writeMode` 只在第一次决定模式；之后以设置页为准。

```yaml
- id: write-tool-switch
  config:
    enabled: true
    writeMode: plugin        # plugin | native
    touchAfterWrite: false   # 原地写之后再次刷新文件时间戳
    tools:                   # 覆盖两个工具名
      write: write_safe
      edit: edit_safe
    log: summary             # summary | writes | none
    debug: false
```

## 卸载

```sh
dsh plugin --profile <配置名> remove dsh-write-tool-switch
```

如果你在 profile 的 `cordis.patch.yml` 里加过 `- id: write-tool-switch` 那一块，删掉它，然后重启。
内置的 `write` 和 `edit` 会立即恢复。

## 仓库结构

`
src/             TypeScript 源码（真正的实现）
client.js        浏览器半边：设置页与会话里的工具卡片
lib/             构建产物，随仓库一起提供，安装时不需要工具链
tests/           单测、渲染测试、序列化安全检查
scripts/         构建、验证、打包
locale/          插件管理里显示的标题与描述
docs/            唯一一张功能图和它的文档
icon.svg         插件图标
cordis.patch.yml  本插件插入的插件行
`

## 开发

源码是 `src/` 下的 TypeScript。`lib/` 已随仓库提交，所以安装时不需要编译器；
改动 `src/` 后重新构建，并把两者一起提交。

```sh
node scripts/build.mjs    # src/ -> lib/
node scripts/verify.mjs   # 构建 + 语法 + 单测 + 设置页渲染
node scripts/pack.mjs     # 验证通过后打包到 D:/dsh-plugins/dist/
```

测试覆盖：返回值必须通过 Host 的无损 JSON 检查、换行符处理、版本围栏、并发写入、
以及会话里的卡片渲染。

## 许可证

0BSD——随便用，署名也可以不要。
