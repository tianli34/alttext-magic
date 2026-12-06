**能随 Shopify 后台语言本地化，但不能给每条内置文案指定自己的译法。** 以嵌入 Shopify 后台的 App Home（iframe）为例，关键是区分：这段文字是组件生成的，还是你的应用传进去的。旧版 Polaris React 的 `<AppProvider i18n={...}>` 不会给 `<s-*>` Web Components 设置翻译。

| 你想翻译的文字 | 怎么处理 |
|---|---|
| `<s-table paginate>` 上一页、下一页箭头的无障碍标签 | **由 Shopify 翻译**，跟随当前登录员工的后台语言。`s-table` 没有公开属性可以改这两个标签。如果必须显示“上一批订单 / 下一批订单”这样的自定义文字，就不要启用 `paginate`，在表格外放两个 `<s-button>`，用自己的译文并接回原来的翻页逻辑。 |
| `<s-modal>` 右上角 × 的“关闭”标签 | **由 Shopify 翻译**。`s-modal` 的 `accessibilityLabel` 是给**整个对话框**命名的，不是改关闭按钮的文案。 |
| `<s-modal>` 底部的“保存 / 取消 / 确认” | **由应用翻译**。这些是你放进 `primary-action`、`secondary-actions` 插槽的按钮。示例里写了 `Save`，切换后台语言后它也不会自己变成“保存”。 |

**实际接法：** 客户端用 `shopify.config.locale` 选择应用自己的词典；服务端首屏可以读 Shopify 发来的 `locale` 查询参数。下面的 `t()` 是**你应用的翻译函数**，不是 Polaris API。

```jsx
<s-modal id="edit-order" heading={t('order.editTitle')}>
  <s-button slot="secondary-actions" commandFor="edit-order" command="--hide">
    {t('actions.cancel')}
  </s-button>
  <s-button slot="primary-action" variant="primary" onClick={handleSave}>
    {t('actions.save')}
  </s-button>
</s-modal>
```

**如果切了中文仍看到英文：** 先确认改的是后台**个人资料 → 首选语言**，不是店铺前台语言。重新从后台打开应用，在应用 iframe 的控制台看 `shopify.config.locale`（官方 Config API 的定义是「正在查看应用的管理员所选后台语言」）。如果它已是中文、内置标签仍是英文，去 `window.polaris.translations` 对一下对应 key 是不是空——空就走 Polaris 内置英文词典，这是 fallback 行为，不是加载顺序问题（`polaris.js` 给 `globalThis.polaris` 定义了 setter，谁先加载都会重建翻译上下文，初始化时也已处理「global 已存在」的情况）。可以直接看 `window.polaris?.translations?.pagination` 核对实际收到的译文。**依据**：CDN 产物 `polaris.js` 里 `translate` 的实现是「先查宿主下发的 `polaris.translations`，查不到再退回内置英文词典」，不需要给应用再套一层 React Provider。