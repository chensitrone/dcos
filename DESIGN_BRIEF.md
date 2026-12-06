# Digital Court OS · 设计简报

> 供 taste-skill / redesign-existing-projects 等设计 skill 读取。
> 本项目有成熟的 UI 体系——生成任何前端代码前，先读此简报。

## 品牌身份

本地 AI Agent 组织操作系统——用中国古代朝廷架构管理多 Agent 协作。用户是项目发起人（非全职程序员）。调性：**沉稳、系统感、可读性强**——不是炫酷的 AI 产品，是工具型 OS。

## 设计语言关键词

- **朝廷/官僚系统感**：表格、列表、归档、状态标签
- **功能优先**：信息密度中等偏高，但不是 cockpit
- **暗色倾向**：深色背景为主，减少视觉疲劳
- **官方文档感**：类似 Linear 任务面板 + Notion 数据页的结合

## 三旋钮预设

| 旋钮 | 值 | 说明 |
|------|-----|------|
| `DESIGN_VARIANCE` | 4 | 对称稳重，表格/列表/归档型布局 |
| `MOTION_INTENSITY` | 2 | 几乎静态，工具型产品不需要炫动效 |
| `VISUAL_DENSITY` | 6 | 数据密集型，但保持可读间距 |

## 技术约束

- Next.js 16 + React 19 + Tailwind + shadcn/ui
- 数据页多（任务/官员/复盘/功劳簿/决策录/制度）
- 已有完整的 mock 数据和 7 个页面，不要重构现有 IA
- 任何 visual 改动走 §11.C preservation 规则

## 参考

- 调性参考：Linear（任务管理）+ Notion（数据页）+ GOV.UK（可读性）
- 拒绝参考：Dribbble 炫技、Apple 流光、Awwwards 实验性
