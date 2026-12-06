**在 Shopify App Home 的普通 `<s-button>` 上，可以直接用。** `onClick` 和 `disabled` 都是 Shopify 明确支持的用法，React 19 不需要额外用 `ref` 绑定 `click`。

```jsx
<s-button onClick={handleSave} disabled={!canSave}>
  保存
</s-button>
```

- **`disabled` 要传布尔值。** `disabled={true}` 会阻止用户点击和聚焦；`disabled={false}` 会启用按钮。不要写 `disabled="false"`：HTML 布尔属性只看是否存在。React 19 服务端渲染时会省略值为 `false` 的属性，不需要改传 `undefined`。
- **禁用行为由组件实现，不是所有 `s-*` 都有。** 例如 `<s-link>` 没有 `disabled`。如果目的是防止重复保存，除了禁用按钮，还应在保存逻辑里检查是否已有请求在进行。

一个值得单独排查的例外：如果**正文按钮正常，只有 `<s-page>` 标题栏按钮在客户端切页后点不动**，Shopify 曾在 Chrome 143 复现过这个插槽问题。可以把同一按钮放到正文做对照；不要同时绑定 JSX `onClick` 和原生 `click` 来兜底，否则一次点击可能执行两次。