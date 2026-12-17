import type {
  V2PostPoll,
  V2GroupCategory,
  V2GroupPostPermission,
  V2GroupPrivacy,
  V2GroupRole
} from './v2';

export type GroupPrivacy = V2GroupPrivacy;
export type GroupRole = V2GroupRole;
export type GroupCategory = V2GroupCategory;

export interface GroupOwner {
  id: number;
  username: string;
  nickname: string;
  avatar: string;
}

export interface Group {
  id: number;
  slug?: string;
  name: string;
  description: string;
  avatar: string;
  coverImage?: string;
  privacy: GroupPrivacy;
  isActive?: boolean;
  joinApproval: boolean;
  postPermission: V2GroupPostPermission;
  memberCount: number;
  postCount: number;
  createdAt: string;
  updatedAt: string;
  owner: GroupOwner;
  isMember?: boolean;
  isOwner?: boolean;
  isAdmin?: boolean;
  membershipRole?: GroupRole | null;
  membershipStatus?: string | null;
  category?: GroupCategory | null;
  tags?: string[];
}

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

export interface GroupPostMedia {
  type: 'image' | 'video';
  url: string;
  thumbnail?: string;
}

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

export interface GroupPost {
  markdown?: string;
  poll?: V2PostPoll;
  groupId?: number;
  id: number;
  content: string;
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
  isBookmarked?: boolean;
  groupName?: string;
  groupSlug?: string;
  bookmarkedAt?: string;
  createdAt: string;
}

export interface GroupStatsData {
  totalGroups: number;
  myGroups: number;
  pendingInvites: number;
  todayPosts: number;
  activeMembers: number;
  newMembers: number;
}

export interface GroupFiltersData {
  search: string;
  privacy: string;
  category: string;
  sortBy: string;
}

export interface CreateGroupData {
  name: string;
  description: string;
  avatar: string;
  coverImage: string;
  privacy: GroupPrivacy;
  category: GroupCategory;
  tags: string[];
}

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

export interface GroupListResult {
  groups: Group[];
  total: number;
  hasNext: boolean;
}

export interface GroupDetailResult {
  members: GroupMember[];
  posts: GroupPost[];
}

export interface GroupPostFeedOptions {
  groupId?: number;
  type?: 'all' | 'pinned' | 'announcement';
  page: number;
  pageSize: number;
}

export interface GroupPostFeedResult {
  groups: Group[];
  posts: GroupPost[];
  total: number;
  hasNext: boolean;
}
