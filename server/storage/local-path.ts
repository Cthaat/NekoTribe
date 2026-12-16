// 本地存储路径安全校验与解析模块：严格拦截非法字符、路径穿越、Windows 保留设备名
// 及目录/文件符号链接逃逸，供 LocalStorageProvider、S3StorageProvider 键校验与删除流程共用。
import {StorageHttpError} from './http';
import fs from 'node:fs/promises';
import path from 'node:path';

// 归一化存储键为正斜杠分隔形式并逐段执行安全检查：
// 禁止空段、`.`/`..`、ASCII 控制符与跨平台非法文件名字符、末尾点/空格以及 Windows 保留设备名。
export function normalizeLocalStorageKey(key:string):string {
  const normalized=key.replace(/\\/g,'/');
  const parts=normalized.split('/');
  if(parts.some(part=>!part||part==='.'||part==='..'||/[\x00-\x1f\x7f<>:"|?*]/.test(part)||/[. ]$/.test(part)||/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/i.test(part.split('.')[0]!.replace(/ +$/,'')))) {
    throw new StorageHttpError(400,'非法存储路径');
  }
  return normalized;
}

// 判断存储键是否属于私密作用域（聊天或私密帖子附件），私密对象必须经鉴权接口读取。
export function isPrivateStorageKey(key: string): boolean {
  return key.startsWith('private/chat/') || key.startsWith('private/post/');
}

// 判断存储键首段是否为系统保留前缀（temp 或 private），用于阻断公开读写与公开 URL 删除越权。
export function reservedStoragePrefix(key: string): boolean {
  const prefix = key.split('/')[0]?.toLowerCase();
  return prefix === 'temp' || prefix === 'private';
}

// 校验单级目录节点不是符号链接且确为真实目录；允许创建时在并发 mkdir 撞上 EEXIST 后重新 lstat 核验。
async function checkedDirectory(directory:string,create:boolean):Promise<void> {
  let stat;
  try { stat=await fs.lstat(directory); }
  catch(error) {
    if(!create||(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    try { await fs.mkdir(directory); }
    catch(caught) { if((caught as NodeJS.ErrnoException).code!=='EEXIST')throw caught; }
    stat=await fs.lstat(directory);
  }
  if(stat.isSymbolicLink()||!stat.isDirectory())throw new StorageHttpError(400,'非法存储路径');
}

// 以配置根目录的 realpath 为可信起点，逐级下行核验（并按需创建）每个子目录，杜绝中间符号链接穿越。
async function walkDirectories(root:string,parts:string[],create:boolean):Promise<string> {
  // The configured root is trusted and may itself be an administrator mount.
  if(create)await fs.mkdir(root,{recursive:true});
  let current=await fs.realpath(root);
  for(const part of parts) {
    current=path.join(current,part);
    await checkedDirectory(current,create);
  }
  return current;
}

// 校验目录键并逐级安全创建本地存储子目录，返回规范化后的绝对路径。
export async function ensureLocalStorageDirectory(root:string,key:string):Promise<string> {
  return await walkDirectories(root,normalizeLocalStorageKey(key).split('/'),true);
}

// 将存储键安全解析为根目录下的目标文件绝对路径：
// 父目录链逐级防符号链接，末级文件若已存在则禁止符号链接与非普通文件，不存在（ENOENT）则允许用于写入。
export async function resolveLocalStoragePath(root:string,key:string,createParents=false):Promise<string> {
  const parts=normalizeLocalStorageKey(key).split('/');
  const leaf=parts.pop()!;
  const parent=await walkDirectories(root,parts,createParents);
  const target=path.join(parent,leaf);
  try {
    const stat=await fs.lstat(target);
    if(stat.isSymbolicLink())throw new StorageHttpError(400,'非法存储路径');
    if(!stat.isFile())throw new StorageHttpError(404,'文件不存在');
  } catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error; }
  return target;
}
