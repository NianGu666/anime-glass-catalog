# ANIME GLASS 分类目录

这是 ANIME GLASS 的**自建分类目录**，用于告诉应用「哪张图属于哪个分类」。

## 图片从哪来

不托管图片，只登记图片地址。地址全部指向 Yrrlyb 图库的 CDN（`img.yrrlyb.top`），
和 App 内原有的图源是同一批文件，不额外消耗流量，也不涉及图片版权问题。

## 怎么加图

编辑 `catalog.json`，在对应分类数组里追加一条：

```json
{ "u": "https://img.yrrlyb.top/large/文件名.jpg", "t": "标题" }
```

- `u`：图片地址，必须是 `img.yrrlyb.top` 域名
- `t`：显示标题，留空会自动生成

## 分类 ID

| ID | 名称 |
| --- | --- |
| girls | 二次元少女 |
| boys | 二次元少年 |
| characters | 动漫角色 |
| landscape | 风景插画 |
| healing | 治愈系 |
| scifi | 科幻未来 |
| cyberpunk | 赛博朋克 |
| chibi | Q版萌系 |
| couple | 情侣壁纸 |

## 规则

1. 一张图只能出现在一个分类里
2. 分类必须准确，不确定的不要加
3. 不要用其他来源的图片冒充

## 应用怎么读

App 从以下地址拉取（可自行替换）：
```
https://ghproxy.net/https://raw.githubusercontent.com/NianGu666/anime-glass-catalog/main/catalog.json
```
