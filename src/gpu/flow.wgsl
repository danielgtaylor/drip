struct Flux { w:f32, m:f32, dye:vec4f }
fn face(a:Cell,b:Cell,h:vec4f,j:vec4f,drive:f32)->Flux{
  let wa=a.w; let wb=b.w;
  if(wa+wb<.00001 || a.bound<0. || b.bound<0.){return Flux();}
  let tooth=cfg.opt.x; let mobility=cfg.opt.y; let edge=cfg.opt.z;
  let spread=cfg.args.w;
  let low=min(wa,wb);let high=max(wa,wb);
  let terrain=(h.x-j.x)*tooth;
  let pressure=(wa-wb)+terrain*min(.16,low*.8);
  let grav=drive*sat((high-.16)*.85);
  let oily=a.oil+b.oil>.025;
  let sourceFilm=select(wb,wa,grav>0.0);
  let push=grav*select(min(1.7,sourceFilm),sourceFilm,oily);
  var flux=pressure*spread+push;
  if(oily){
    let rise=a.oil-b.oil;
    let driveOil=.2*(h.y-j.y)+.018*terrain+.42*rise;
    let onOil=sat(min(a.oil,b.oil)*7.0);
    let submerged=onOil*sat((wa+wb-.74)*.82);
    let beading=pressure*spread*(1.0-onOil*(.60+.52*sat(1.0-high*.58)))+sat(.55*high)*clamp(driveOil,-.18,.18);
    flux=push+(1.0-submerged)*beading+submerged*(wa-wb+rise)*.138;
    if(flux*rise<0.0 && abs(rise)>.35){flux*=sat((select(wb,wa,flux>0.0)-abs(rise)*.85)*2.2);}
    if(low<.03 && high<1.35 && abs(grav)<.1){flux*=sat(low*33.4+high*.075);}
  }
  let supply=select(wb,wa,flux>0.0);
  let limit=supply*(.114+select(0.0,abs(drive)*.31,flux*drive>0.0));
  flux=clamp(flux,-limit,limit);
  if(low<.065 && !oily){
    let dry=select(h,j,wa>wb);
    let resist=tooth*(.32*dry.x+.86*dry.z+.42*dry.y);
    let invade=sat((high-.35-resist)*1.6)*sat(.62-1.18*resist);
    flux*=max(low*15.38,invade);
  }
  if(a.m+b.m<1e-8){return Flux(flux,0,vec4f(0));}
  let rim=select(sat(1.0-low*1.55)*sat(low*27.0),0.0,oily);
  var D=mobility*(.038+select(.043*sat(low-.18),0.0,oily))*min(1.0,low*4.0)*(1.0-min(.91,.52*edge)*rim);
  if(oily){
    let overlap=min(a.oil+wa,b.oil+wb)-max(a.oil,b.oil);
    D*=(.15+.85*sat(low*.97))*sat(overlap*4.0);
  }
  var adv=abs(flux)/(supply+.0001);
  if(rim>0.0 && flux*pressure>0.0){adv+=edge*rim*.8*max(0.0,abs(pressure)-.012);}
  let outA=min(.115+max(0.0,drive)*.31,(D+select(0.0,adv,flux>0.0))*select(1.0,1.34,a.oil>.025));
  let outB=min(.115+max(0.0,-drive)*.31,(D+select(0.0,adv,flux<0.0))*select(1.0,1.34,b.oil>.025));
  let left=outA*max(0.0,a.m-a.bound);
  let right=outB*max(0.0,b.m-b.bound);
  return Flux(flux,left-right,dyes(a)*(left/max(a.m,1e-12))-dyes(b)*(right/max(b.m,1e-12)));
}
fn pin(left:f32,h:f32,right:f32,mass:f32,film:f32,t:vec4f)->f32{
  let a=h-left; let b=h-right;
  var lip=sat((max(abs(a),abs(b))-.14)*1.6);
  if(lip>0.0 && a+b>.1 && min(left,right)>.025){
    let crown=sat((a+b-.1)*1.25);
    let solids=sat(mass/(film+.32));
    lip*=1.0-crown*(.96-.65*solids*solids);
  }
  var grip=(.012+.52*lip)*(1.0+.32*t.z-.14*t.y);
  if(film>1.35){grip/=1.0+(film-1.35)*.58;}
  return min(mass,1.35)*sat(grip);
}

struct Pair { a: Cell, b: Cell }
fn bleed(first:Cell,second:Cell,wetA:f32,wetB:f32,strength:f32,edge:f32,channel:f32)->Pair{
  var a=first; var b=second;
  let low=min(a.w,b.w); let diff=a.w-b.w;
  var left=0.0; var right=0.0;
  if(moving()){
    if(low<.1){return Pair(a,b);}
    left=strength*sat((low-.1)*2.3);right=left;
  }else if(low>1.08){
    let water=strength*.28*diff;
    a.w-=water; b.w+=water;
    let drift=strength*clamp(diff*.087,-.32,.32);
    left=strength+drift;right=strength-drift;
  }else{
    let high=max(a.w,b.w);
    if(high<.045){return Pair(a,b);}
    let moist=sat((select(wetA,wetB,diff>0.0)-.18)*1.8);
    let path=max(sat(low*1.3),moist*.72);
    let pulse=sat((abs(diff)-.045)*1.35)*sat(1.15-low);
    let suction=moist*sat(abs(diff)*4.)*sat(1.-2.*low);
    let flow=.28+.22*pulse+suction*(.38+1.28*channel);
    let water=strength*path*clamp(flow,.045,1.16)*diff;
    a.w-=water; b.w+=water;
    if(a.m+b.m<1e-7){return Pair(a,b);}
    if(low<.22){
      let lift=(1.98-9.0*low)*moist*water*(1.+.32*suction);
      if(diff>0.0){b.bound*=1.0-sat(lift);}else{a.bound*=1.0-sat(-lift);}
    }
    let carry=water*(1.0+(.8+.9*edge)*pulse)/(high+.035);
    let blend=strength*sat((low-.1)*1.04)*(1.0-.86*pulse);
    left=min(.94,blend+max(0.0,carry)); right=min(.94,blend-min(0.0,carry));
  }
  if(a.m+b.m<1e-7){return Pair(a,b);}
  left*=max(0.0,a.m-a.bound);right*=max(0.0,b.m-b.bound);
  let dye=dyes(a)*(left/max(a.m,1e-12))-dyes(b)*(right/max(b.m,1e-12));
  let A=dyes(a)-dye;let B=dyes(b)+dye;
  return Pair(Cell(a.w,a.m+(right-left),A.x,A.y,A.z,A.w,a.bound,a.oil),
              Cell(b.w,b.m+(left-right),B.x,B.y,B.z,B.w,b.bound,b.oil));
}
fn moving()->bool{return dot(cfg.args.xy,cfg.args.xy)>.0027;}
fn distanceTo(t:vec4f)->i32{
  let distance=select(select(6,9,cfg.extra.x>=2.0),13,moving());
  return max(3,distance+i32(t.z*3.5+t.y*2.4));
}
fn mixing(t:vec4f)->f32{return clamp(cfg.extra.y*(.84+1.62*t.z-.96*t.y),0.0,.38);}
fn connected(c:Cell,d:f32)->bool{return (c.w>.12||d>.2)&&c.oil<.025;}

@group(0) @binding(5) var<storage,read> traps: array<u32>;
@group(0) @binding(6) var<storage,read_write> halo: array<Stored>;
// The step that last moved water in each slot, followed by the first step
// after the page itself last changed each tile (wake in page.js).
@group(0) @binding(9) var<storage,read_write> flowing:array<atomic<u32>>;
fn woken(slot:u32)->u32{return atomicLoad(&flowing[cfg.size.z*cfg.size.w+slot]);}
// Water can only be where it was a step ago or where the page put it.
fn recent(slot:u32)->bool{
  let now=u32(cfg.extra.z);
  return slot>0u && (atomicLoad(&flowing[slot])+1u>=now || woken(slot)>=now);
}
// Look for water in one of the 64 columns of a tile. Read four rows at a
// time, or a dry column waits for 64 reads in turn.
fn holdsWater(slot:u32,column:u32)->bool{
  for(var i=slot*4096u+column;i<(slot+1u)*4096u;i+=256u){
    let film=vec4f(state[i].w,state[i+64u].w,state[i+128u].w,state[i+192u].w);
    let damp=vec4f(moisture[i],moisture[i+64u],moisture[i+128u],moisture[i+192u]);
    if(any(film>vec4f(0))||any(damp>vec4f(0))){return true;}
  }
  return false;
}
var<workgroup> needed:u32;

// Copy only the endpoints of each 64-cell line. A dry tile needs that just
// for a neighbour whose water may arrive in this sweep. A tile that is
// skipped keeps its old endpoints. So the page must name a tile when it adds
// water there, or that water will not move, and also when it takes water
// away, or a neighbour will draw paint from endpoints that are long gone.
@compute @workgroup_size(64)
fn capture(@builtin(global_invocation_id) id:vec3u){
  let base=(id.z+1u)*4096u;
  let dir=direction();
  let corner=pixel(vec3u(0,0,id.z));
  let before=slot(corner-dir);
  let after=slot(corner+dir*64);
  // 0 skips the tile, 1 only copies, 2 also looks for water.
  if(id.x==0u){
    needed=select(u32(recent(before)||recent(after)),2u,recent(id.z+1u));
  }
  let need=workgroupUniformLoad(&needed);
  if(need==0u){return;}
  let a=base+select(id.x*64u,id.x,dir.y==1);
  let b=a+select(63u,4032u,dir.y==1);
  let h=(id.z+1u)*128u+id.x;
  halo[h]=state[a];
  halo[h+64u]=state[b];
  if(need==1u){return;}
  // This sweep moves water by one cell. Wake the adjacent tile only
  // at a wet endpoint. Slot zero is the unused off-page sentinel.
  if(state[a].w>0.0){atomicStore(&flowing[before],u32(cfg.extra.z));}
  if(state[b].w>0.0){atomicStore(&flowing[after],u32(cfg.extra.z));}
  if(holdsWater(id.z+1u,id.x)){atomicStore(&flowing[id.z+1u],u32(cfg.extra.z));}
}
// List the tiles with water moved after one step or woken since another.
// Keep them in page order, because neighbours share cached paper and paint.
// The list starts with the sizes of two indirect dispatches. They cover each
// tile with 64 lines or with 8x8 blocks.
struct List { lines:array<u32,3>, blocks:array<u32,3>, moved:u32, woken:u32, slots:array<u32> }
@group(0) @binding(12) var<storage,read_write> list:List;
var<workgroup> found:array<u32,64>;
fn wanted(k:u32)->bool{
  return atomicLoad(&flowing[k+1u])>list.moved || woken(k+1u)>list.woken;
}
@compute @workgroup_size(64)
fn gather(@builtin(local_invocation_index) lane:u32){
  let count=cfg.size.z*cfg.size.w;
  let share=(count+63u)/64u;
  let end=min(count,(lane+1u)*share);
  var n=0u;
  for(var k=lane*share;k<end;k++){n+=u32(wanted(k));}
  found[lane]=n;
  workgroupBarrier();
  n=0u;
  for(var i=0u;i<lane;i++){n+=found[i];}
  for(var k=lane*share;k<end;k++){if(wanted(k)){list.slots[n]=k;n++;}}
  if(lane==63u){list.lines[2]=n;list.blocks[2]=n;}
}
// Wind belongs to the outgoing face. A neighbour uses this same
// velocity for its incoming flux, so wind cannot create water or dye.
@group(0) @binding(8) var<storage,read_write> air:array<u32>;
fn flowSpeed(i:u32,dir:vec2i)->f32{
  var v=cfg.args.xy;
  if(arrayLength(&air)>1u){
    v+=unpack2x16float(air[i]);
    v/=max(1.,(abs(v.x)+abs(v.y))/.42);
  }
  return dot(v,vec2f(dir));
}
@compute @workgroup_size(128)
fn fade(@builtin(global_invocation_id) id:vec3u){
  let i=(id.y+1u)*4096u+id.x;
  let v=unpack2x16float(air[i])*.91;
  air[i]=select(0u,pack2x16float(v),abs(v.x)+abs(v.y)>.005);
}
// A workgroup owns an entire line. The barrier separates all reads from
// all writes.
@compute @workgroup_size(64)
fn advance(@builtin(global_invocation_id) index:vec3u){
  let dir=direction();
  let id=listed(index);
  let p=pixel(vec3u(vec2u(dir)*id.x+vec2u(dir.yx)*id.y,id.z));
  let valid=onPage(p);
  let i=(id.z+1u)*4096u+select(id.y*64u+id.x,id.x*64u+id.y,dir.y==1);
  let drive=flowSpeed(i,dir);
  var c=readCell(i);var wet=moisture[i];
  let t=pattern(p);
  var prev=c;var next=c;var left=Flux();var right=Flux();
  if(valid && inside(p-dir)){
    if(id.x==0u){prev=decode(halo[slot(p-dir)*128u+64u+id.y]);}
    else{prev=readCell(i-select(1u,64u,dir.y==1));}
    left=face(prev,c,pattern(p-dir),t,flowSpeed(ix(p-dir),dir));
  }
  if(valid && inside(p+dir)){
    if(id.x==63u){next=decode(halo[slot(p+dir)*128u+id.y]);}
    else{next=readCell(i+select(1u,64u,dir.y==1));}
    right=face(c,next,t,pattern(p+dir),drive);
  }
  storageBarrier();
  if(!valid){return;}
  let dw=2.0*(left.w-right.w); let dm=2.0*(left.m-right.m);
  let absorb=cfg.args.z;let tooth=cfg.opt.x;let edge=cfg.opt.z;let drying=cfg.opt.w;
  if(c.w>0.0 || dw!=0.0 || dm!=0.0){
    let film=max(0.0,c.w+dw);
    let mass=max(0.0,c.m+dm);
    let oil=c.oil>.025;
    let thin=sat(1.0-film*3.25);let hollow=sat(.48-t.x*tooth*.54);
    let wick=select(min(film,absorb*(1.0-wet)*(.008-.003*thin)*(.8+.4*hollow)),0.0,oil);
    wet=sat(wet+wick*3.8-.006*absorb*drying);
    let evap=select(.0034+thin*thin*.0024,.008+.005*film+.006*thin,oil);
    let remain=max(0.0,film-wick-evap*drying);
    var bound=c.bound;
    if(dw>0.0 && c.w<.14){bound*=1.0-sat(dw*select(.58+.55*wet,1.2,oil));}
    if(oil && mass>bound){bound=max(bound,pin(prev.oil,c.oil,next.oil,mass,film,t));}
    let trap=f32((traps[i>>2u]>>((i&3u)*8u))&255u)*(1.0/255.0);
    let settle=select(absorb*(.00025+.0009*hollow*hollow*hollow+.0072*trap+.013*edge*thin*thin*thin),.0002,oil);
    bound+=(mass-bound)*sat((settle+.16*wick)/(film+.045));
    let dye=dyes(c)+2.0*(left.dye-right.dye);
    c=Cell(select(remain,0.0,remain<.0001),mass,dye.r,dye.g,dye.b,dye.a,
      select(min(mass,bound),mass,remain<.0001),c.oil);
  }else if(wet>0.0){
    wet=max(0.0,wet-.006*absorb*drying);
    c.bound=c.m;
  }

  storeCell(i,c);moisture[i]=wet;
}

// Resolve the packed slot once per tile, keeping the connected length
// along the entire capillary path across tile boundaries.
fn disperse(start:vec2i,end:i32){
  let dir=direction();
  var run=0;
  let stride=select(1u,64u,dir.y==1);
  let line=u32(start.x+start.y);
  if(!onPage(start)){return;}
  for(var base=0;base<end;base+=64){
    let origin=start+dir*base;
    let tile=slot(origin);
    if(tile==0u||atomicLoad(&flowing[tile])!=u32(cfg.extra.z)){run=0;continue;}
    let first=tile*4096u+select((line&63u)*64u,line&63u,dir.y==1);
    let n=min(end-base,64);
    for(var j=0;j<n;j++){
      let p=origin+dir*j;
      let i=first+u32(j)*stride;
      let a=readCell(i);let wet=moisture[i];
      run=select(0,run+1,connected(a,wet));
      if(run<=3){continue;}
      let t=pattern(p);let reach=distanceTo(t);
      if(run>reach && (!moving() || select(t.w,-t.w,dir.y==1)>.36)){
        let k=ix(p-dir*reach);let b=readCell(k);
        if(a.w+b.w>0.0){
          let pair=bleed(a,b,wet,moisture[k],min(.38,mixing(t)),cfg.opt.z,cfg.opt.x*(t.z-.42*t.x));
          storeCell(i,pair.a);storeCell(k,pair.b);
        }
      }
    }
  }
}
@compute @workgroup_size(32)
fn ordered(@builtin(global_invocation_id) id:vec3u){
  let dir=direction();
  disperse(dir.yx*i32(id.x),i32(select(cfg.size.x,cfg.size.y,dir.y==1)));
}

// Read back a single flag periodically so the clock can go idle.
@group(0) @binding(7) var<storage,read_write> awake:atomic<u32>;
@compute @workgroup_size(64)
fn wet(@builtin(workgroup_id) tile:vec3u,@builtin(local_invocation_index) lane:u32){
  if(lane==0u){needed=u32(recent(tile.x+1u));}
  if(workgroupUniformLoad(&needed)==0u){return;}
  if(holdsWater(tile.x+1u,lane)){atomicOr(&awake,1u);}
}
