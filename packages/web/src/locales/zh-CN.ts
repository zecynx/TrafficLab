/**
 * zh-CN message catalog.
 *
 * Key conventions: page-specific copy lives under `page.<page>.<key>`, shell
 * copy under `layout.*`, and cross-page words under `common.*` / `error.*`.
 * Components must never hard-code Chinese copy; pages add their own keys here.
 */
export default {
  layout: {
    brand: "TrafficLab",
    menu: "主菜单",
    logout: "退出登录",
    login: "登录",
  },
  page: {
    home: {
      title: "欢迎使用 TrafficLab",
      description: "实验管理控制台已就绪。",
      placeholder: "M2 起将在此展示实验列表。",
    },
  },
  common: {
    loading: "加载中…",
    empty: "暂无数据",
    cancel: "取消",
    confirm: "确定",
    save: "保存",
    create: "创建",
    copy: "复制",
    copied: "已复制",
    close: "关闭",
    retry: "重试",
    search: "搜索",
    reset: "重置",
    previous: "上一页",
    next: "下一页",
  },
  error: {
    unauthorized: "登录状态已失效，请重新登录。",
    forbidden: "没有权限执行此操作。",
    not_found: "资源不存在。",
    invalid_credentials: "邮箱或密码错误。",
    invalid_params: "提交的数据有误，请检查后重试。",
    registration_closed: "初始化已完成，无法再次注册。",
    email_taken: "该邮箱已被使用。",
    unknown: "发生未知错误。",
  },
};
