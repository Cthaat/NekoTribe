/**
 * 群组社区模块前端领域模型、表单载荷与列表结果契约定义。
 * 复用 `v2.ts` 中的群组枚举类型，提供给群组广场、群组详情、成员管理、群内发帖及邀请流程页面/Store 使用。
 */
import type {
  V2PostPoll,
  V2GroupCategory,
  V2GroupPostPermission,
  V2GroupPrivacy,
  V2GroupRole
} from './v2';

/** 群组隐私级别（公开、私有、秘密）前端别名。 */
export type GroupPrivacy = V2GroupPrivacy;
/** 群组成员角色（群主、管理员、版主、普通成员）前端别名。 */
export type GroupRole = V2GroupRole;
/** 群组分类枚举前端别名。 */
export type GroupCategory = V2GroupCategory;

/** 群主或群内作者/邀请人的轻量用户摘要结构。 */
export interface GroupOwner {
  id: number;
  username: string;
  nickname: string;
  avatar: string;
}

/** 群组核心视图模型，同时承载群基础资料、治理配置及当前用户的成员权限状态。 */
export interface Group {
  id: number;
  slug?: string;
  name: string;
  description: string;
  avatar: string;
  coverImage?: string;
  privacy: GroupPrivacy;
  isActive?: boolean;
  /** 新成员申请加入时是否必须经管理员审批。 */
  joinApproval: boolean;
  /** 群内发帖权限控制策略（全员/版主及以上/仅管理员）。 */
  postPermission: V2GroupPostPermission;
  memberCount: number;
  postCount: number;
  createdAt: string;
  updatedAt: string;
  owner: GroupOwner;
  /** 以下可选字段描述当前登录用户在该群中的身份与成员关系快照。 */
  isMember?: boolean;
  isOwner?: boolean;
  isAdmin?: boolean;
  membershipRole?: GroupRole | null;
  membershipStatus?: string | null;
  category?: GroupCategory | null;
  tags?: string[];
}

/** 群组成员列表项视图模型，包含角色、在群状态及禁言截止时间。 */
export interface GroupMember {
  id: number;
  userId: number;
  username: string;
  nickname: string;
  avatar: string;
  role: GroupRole;
  status: string;
  joinedAt: string;
  isMuted?: boolean;
  mutedUntil?: string;
  lastActiveAt?: string;
}

/** 群组帖子附带的媒体项（图片或视频及其缩略图）。 */
export interface GroupPostMedia {
  type: 'image' | 'video';
  url: string;
  thumbnail?: string;
}

/** 群组帖子卡片上内嵌的所属群组摘要及当前用户在该群的交互权限。 */
export interface GroupPostGroup {
  id: number;
  name: string;
  avatar: string;
  privacy: GroupPrivacy;
  isActive?: boolean;
  isMember?: boolean;
  canComment?: boolean;
  canManage?: boolean;
}

/** 群组帖子视图模型，支持纯文本、Markdown 富文本、投票组件、置顶与公告标识。 */
export interface GroupPost {
  markdown?: string;
  poll?: V2PostPoll;
  groupId?: number;
  id: number;
  content: string;
  /** 作者基础信息与在该群中的角色及与当前用户的社交关系。 */
  author: GroupOwner & {
    relation?: string;
    role: GroupRole;
  };
  group?: GroupPostGroup;
  media?: GroupPostMedia[];
  isPinned?: boolean;
  isAnnouncement?: boolean;
  likeCount: number;
  commentCount: number;
  isLiked?: boolean;
  createdAt: string;
}

/** 群组概览面板统计指标。 */
export interface GroupStatsData {
  totalGroups: number;
  myGroups: number;
  pendingInvites: number;
  todayPosts: number;
  activeMembers: number;
  newMembers: number;
}

/** 群组发现页前端筛选条件状态。 */
export interface GroupFiltersData {
  search: string;
  privacy: string;
  category: string;
  sortBy: string;
}

/** 创建新群组的表单数据。 */
export interface CreateGroupData {
  name: string;
  description: string;
  avatar: string;
  coverImage: string;
  privacy: GroupPrivacy;
  category: GroupCategory;
  tags: string[];
}

/** 编辑群组基础资料与治理设置的表单数据。 */
export interface UpdateGroupData {
  name: string;
  description: string;
  avatar: string;
  coverImage: string;
  privacy: GroupPrivacy;
  joinApproval: boolean;
  postPermission: V2GroupPostPermission;
  category: GroupCategory | null;
  tags: string[];
}

/** 用户收到的群组邀请卡片视图模型，包含目标群摘要、邀请人信息与过期时间。 */
export interface GroupInviteView {
  id: number;
  group: {
    id: number;
    name: string;
    avatar: string;
    memberCount: number;
    description: string;
  };
  inviter: GroupOwner;
  message?: string;
  createdAt: string;
  expiresAt?: string;
}

/** 群组列表分页查询结果。 */
export interface GroupListResult {
  groups: Group[];
  total: number;
  hasNext: boolean;
}

/** 群组详情页一次性聚合加载的成员列表与群内帖子列表。 */
export interface GroupDetailResult {
  members: GroupMember[];
  posts: GroupPost[];
}

/** 群组帖子信息流查询选项；省略 `groupId` 时查询跨群聚合动态。 */
export interface GroupPostFeedOptions {
  groupId?: number;
  type?: 'all' | 'pinned' | 'announcement';
  page: number;
  pageSize: number;
}

/** 群组帖子信息流返回结果，同时附带关联群组元数据与分页游标状态。 */
export interface GroupPostFeedResult {
  groups: Group[];
  posts: GroupPost[];
  total: number;
  hasNext: boolean;
}
