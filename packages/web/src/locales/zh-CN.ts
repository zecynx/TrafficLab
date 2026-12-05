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
    userMenu: "用户菜单",
    nav: {
      home: "概览",
      members: "成员管理",
      tokens: "API Token",
      audit: "审计日志",
      comingSoon: "即将上线",
    },
    role: {
      tenant_admin: "租户管理员",
      experimenter: "实验负责人",
      viewer: "只读成员",
    },
  },
  page: {
    home: {
      title: "欢迎使用 TrafficLab",
      description: "实验管理控制台已就绪。",
      placeholder: "M2 起将在此展示实验列表。",
    },
    setup: {
      title: "初始化 TrafficLab",
      description: "创建第一个管理员账号，完成工作区初始化。",
      name: "姓名",
      namePlaceholder: "请输入姓名",
      email: "邮箱",
      emailPlaceholder: "you@example.com",
      password: "密码",
      passwordPlaceholder: "设置登录密码",
      submit: "创建管理员账号",
      submitting: "正在创建…",
      haveAccount: "已经有账号？",
      toLogin: "去登录",
    },
    login: {
      title: "登录 TrafficLab",
      description: "使用工作区账号继续。",
      email: "邮箱",
      emailPlaceholder: "you@example.com",
      password: "密码",
      passwordPlaceholder: "请输入密码",
      submit: "登录",
      submitting: "正在登录…",
    },
    forbidden: {
      title: "403",
      heading: "无权访问",
      description: "当前账号没有访问此页面的权限。",
      backHome: "返回首页",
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
