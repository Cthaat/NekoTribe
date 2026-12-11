import { open } from 'node:fs/promises';
export class InvalidMedia extends Error {}

// Check the EOCD and each central entry against its local header without extracting the archive.
export async function verifyZip(path:string, detected:string) {
  const f=await open(path,'r');
  try {
    const size=(await f.stat()).size;
    const read=async (at:number,n:number)=>{
      if(at<0 || at+n>size) throw new InvalidMedia();
      const buf=Buffer.alloc(n);
      if((await f.read(buf,0,n,at)).bytesRead!==n) throw new InvalidMedia();
      return buf;
    };
    const tail=await read(Math.max(0,size-65557),Math.min(size,65557));
    const end=tail.lastIndexOf(Buffer.from('504b0506','hex'));
    if(end<0 || end+22>tail.length || tail.readUInt16LE(end+20)+end+22!==tail.length ||
       tail.readUInt32LE(end+4)!==0) throw new InvalidMedia();
    const count=tail.readUInt16LE(end+10);
    const cdStart=tail.readUInt32LE(end+16), cdEnd=size-tail.length+end;
    if(count!==tail.readUInt16LE(end+8) || cdStart+tail.readUInt32LE(end+12)!==cdEnd) throw new InvalidMedia();
    let pos=cdStart, localEnd=0;
    const names=new Set<string>(), ranges:{start:number;end:number}[]=[];
    for(let i=0;i<count;i++) {
      const h=await read(pos,46);
      if(h.readUInt32LE(0)!==0x02014b50 || h.readUInt16LE(34)!==0) throw new InvalidMedia();
      const n=h.readUInt16LE(28), at=h.readUInt32LE(42), packed=h.readUInt32LE(20);
      const name=await read(pos+46,n), label=name.toString('utf8').toLowerCase();
      if(names.has(label) || !n || label==='meta-inf/manifest.mf' || label.endsWith('.class')) throw new InvalidMedia();
      names.add(label);
      const lh=await read(at,30);
      if(lh.readUInt32LE(0)!==0x04034b50 || lh.readUInt16LE(26)!==n || !(await read(at+30,n)).equals(name) ||
         lh.readUInt16LE(6)!==h.readUInt16LE(8) || lh.readUInt16LE(8)!==h.readUInt16LE(10) ||
         (lh.readUInt16LE(6)&1)!==0) throw new InvalidMedia();
      let dataEnd=at+30+n+lh.readUInt16LE(28)+packed;
      // Entries with bit 3 use a data descriptor instead of local sizes/CRC.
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
    for(const r of ranges.sort((a,b)=>a.start-b.start)) {
      if(r.start!==localEnd) throw new InvalidMedia();
      localEnd=r.end;
    }
    if(localEnd!==cdStart) throw new InvalidMedia();
    const formats=[['word/','docx'],['ppt/','pptx'],['xl/','xlsx']].filter(([prefix])=>[...names].some(n=>n.startsWith(prefix!)));
    if(formats.length>1 || (formats.length && (formats[0]![1]!==detected || !names.has('[content_types].xml'))) ||
       (['odt','ods','odp'].includes(detected) && !names.has('mimetype'))) throw new InvalidMedia();
  } finally {await f.close();}
}
