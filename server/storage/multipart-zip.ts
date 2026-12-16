// 免解压 ZIP / OOXML / ODF 归档结构完整性与安全校验模块：
// 核对 EOCD、中央目录与本地文件头的一致性及字节区间无重叠/无空洞覆盖，
// 在不解压内容的前提下防御多义夹带、重名条目、加密包、JAR 伪装及办公文档类型欺骗。
import { open } from 'node:fs/promises';
// 媒体内容非法异常：用于区分客户端上传的畸形/违规文件与存储层临时故障。
export class InvalidMedia extends Error {}

// Check the EOCD and each central entry against its local header without extracting the archive.
// 逐层验证 ZIP 归档结构并与魔数探测出的扩展名（detected）做格式交叉核验；任一项不符抛出 InvalidMedia。
export async function verifyZip(path:string, detected:string) {
  const f=await open(path,'r');
  try {
    const size=(await f.stat()).size;
    // 带越界保护的定长定点读取辅助，确保任何指针偏移均落在物理文件范围内。
    const read=async (at:number,n:number)=>{
      if(at<0 || at+n>size) throw new InvalidMedia();
      const buf=Buffer.alloc(n);
      if((await f.read(buf,0,n,at)).bytesRead!==n) throw new InvalidMedia();
      return buf;
    };
    // EOCD 最长位于文件尾 22 + 65535 = 65557 字节内，反向查找签名 504b0506 并核验单卷属性与注释边界。
    const tail=await read(Math.max(0,size-65557),Math.min(size,65557));
    const end=tail.lastIndexOf(Buffer.from('504b0506','hex'));
    if(end<0 || end+22>tail.length || tail.readUInt16LE(end+20)+end+22!==tail.length ||
       tail.readUInt32LE(end+4)!==0) throw new InvalidMedia();
    const count=tail.readUInt16LE(end+10);
    const cdStart=tail.readUInt32LE(end+16), cdEnd=size-tail.length+end;
    if(count!==tail.readUInt16LE(end+8) || cdStart+tail.readUInt32LE(end+12)!==cdEnd) throw new InvalidMedia();
    let pos=cdStart, localEnd=0;
    const names=new Set<string>(), ranges:{start:number;end:number}[]=[];
    // 遍历中央目录（CD）各条目并逐一与对应本地文件头（LFH）交叉比对。
    for(let i=0;i<count;i++) {
      const h=await read(pos,46);
      if(h.readUInt32LE(0)!==0x02014b50 || h.readUInt16LE(34)!==0) throw new InvalidMedia();
      const n=h.readUInt16LE(28), at=h.readUInt32LE(42), packed=h.readUInt32LE(20);
      const name=await read(pos+46,n), label=name.toString('utf8').toLowerCase();
      // 拒绝空名、大小写不敏感重名条目以及 Java JAR/字节码特征文件。
      if(names.has(label) || !n || label==='meta-inf/manifest.mf' || label.endsWith('.class')) throw new InvalidMedia();
      names.add(label);
      const lh=await read(at,30);
      // 核对本地头签名、文件名、标志位、压缩方式与中央目录一致，并拒绝加密条目（flag bit 0）。
      if(lh.readUInt32LE(0)!==0x04034b50 || lh.readUInt16LE(26)!==n || !(await read(at+30,n)).equals(name) ||
         lh.readUInt16LE(6)!==h.readUInt16LE(8) || lh.readUInt16LE(8)!==h.readUInt16LE(10) ||
         (lh.readUInt16LE(6)&1)!==0) throw new InvalidMedia();
      let dataEnd=at+30+n+lh.readUInt16LE(28)+packed;
      // Entries with bit 3 use a data descriptor instead of local sizes/CRC.
      // 校验 CRC32、压缩后大小与未压缩大小（12 字节）：bit 3 置位时从紧随载荷后的数据描述符比对。
      const central=h.subarray(16,28);
      if (lh.readUInt16LE(6)&8) {
        const sig=await read(dataEnd,4);
        if(sig.readUInt32LE(0)===0x08074b50) dataEnd+=4;
        if(!(await read(dataEnd,12)).equals(central)) throw new InvalidMedia();
        dataEnd+=12;
      } else if(!lh.subarray(14,26).equals(central)) throw new InvalidMedia();
      if(dataEnd>cdStart) throw new InvalidMedia();
      ranges.push({start:at,end:dataEnd});
      pos+=46+n+h.readUInt16LE(30)+h.readUInt16LE(32);
    }
    if(pos!==cdEnd) throw new InvalidMedia();
    // 要求所有本地条目的字节区间按偏移排序后从 0 至中央目录起点严密拼接，无空洞、无前置夹带、无重叠。
    for(const r of ranges.sort((a,b)=>a.start-b.start)) {
      if(r.start!==localEnd) throw new InvalidMedia();
      localEnd=r.end;
    }
    if(localEnd!==cdStart) throw new InvalidMedia();
    // 校验 OOXML（docx/pptx/xlsx）与 ODF（odt/ods/odp）内部特征目录及清单文件与探测类型严格一致。
    const formats=[['word/','docx'],['ppt/','pptx'],['xl/','xlsx']].filter(([prefix])=>[...names].some(n=>n.startsWith(prefix!)));
    if(formats.length>1 || (formats.length && (formats[0]![1]!==detected || !names.has('[content_types].xml'))) ||
       (['odt','ods','odp'].includes(detected) && !names.has('mimetype'))) throw new InvalidMedia();
  } finally {await f.close();}
}
