---
name: prisma-query
description: 当需要了解数据库结构时，使用此技能查询 Prisma Schema 的 model 定义、字段类型、enum 值及模型间关联关系。
---

## Target file
- `prisma/schema.prisma`

## How to run
在项目根目录执行 `pq` 命令。

## Commands
model <Name...> 查看单个或多个 Model 定义
enum <Name...> 查看单个或多个 Enum 定义
context <Name> [--depth <n>] 默认输出摘要视图（关系边 + 各层关联数量）
context <Name> --full [--depth <n>] 展开完整字段定义
relations <Name...> 查看外键/复合外键指向与反向引用
field <Model> <Field> 查看字段详细信息
field --attr '<@attribute>' 查找所有含指定属性的字段
field --name <keyword> 按字段名关键词跨 Model 过滤（如所有带 status 的字段）
search <keyword> 全局搜索 Model/字段/类型
models 列出所有 Model
models --detail 列出 Model 字段数/关联 + Enum 概览（高价值总览）

## Examples
pq model User
pq model User Post Comment
pq enum Role
pq context Post
pq context Post --depth 2
pq context Post --full
pq relations Post
pq field User email
pq field --attr '@unique'
pq field --attr '@relation'
pq field --name status
pq search userId
pq models
pq models --detail

注意：pq 前不能加任何前置命令！如 npx、yarn 等，直接在命令行输入 pq 即可!
