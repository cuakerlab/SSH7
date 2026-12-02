/**
 * 界面缩放时，图标要不要跟着放大。
 *
 * **只放小图标**（11~16px，界面控件上的那些）—— 大字跟着放大会让布局失衡。
 * 大图标（18~26px，空状态与提示用的主图形）保持原尺寸：它们本来就是
 * 用来撑住画面的，再放大就喧宾夺主了。
 */
export const SCALABLE_ICON_MAX_SIZE = 16

/**
 * 图标的实际尺寸。
 *
 * 用 `calc(<size>px * var(--ui-scale))` 而不是算好的数字：
 * CSS 变量一变，浏览器自己就重算了，React 不用重新渲染。
 *
 * 注意：SVG 的 `width`/`height` **属性**不认 `calc()`，所以必须走
 * 内联样式（内联样式的优先级高于表现属性）。
 */
export function iconSize(size: number): string {
  if (size <= SCALABLE_ICON_MAX_SIZE) {
    return `calc(${size}px * var(--ui-scale))`
  }
  return `${size}px`
}
