@compute @workgroup_size(128)
fn partition_cells(@builtin(global_invocation_id) id:vec3u){
    let i=id.x;
    if i>=N {return;}
    let cell=vec2i(src[i].xy)/CELL;
    links[i]=atomicExchange(&heads[cell.y*COLS+cell.x],i+1u);
}

@compute @workgroup_size(128)
fn neighbors(@builtin(global_invocation_id) id:vec3u){
    let i=id.x;
    if i>=N {return;}
    let a=src[i];
    let cell=vec2i(a.xy)/CELL;
    var best=N;
    var nearest=4.0*R*R;
    var visits=0u;
    var sum=vec2i(0);
    for(var y=max(0,cell.y-1);y<=min(ROWS-1,cell.y+1);y++){
        for(var x=max(0,cell.x-1);x<=min(COLS-1,cell.x+1);x++){
            var link=atomicLoad(&heads[y*COLS+x]);
            while link!=0u {
                visits++;
                if visits>512u {atomicStore(&stats[0],1u);return;}
                let j=link-1u;
                link=links[j];
                if i==j {continue;}
                let b=src[j];
                let delta=a.xy-b.xy;
                let d2=dot(delta,delta);
                if d2<=f32(CELL*CELL) {
                    let force=pair_force(i,j,a,b);
                    if !all(abs(force)<=vec2f(512)) {atomicStore(&stats[0],2u);return;}
                    sum+=vec2i(sign(force)*floor(abs(force*4096.0)+vec2f(0.5)));
                }
                if d2<nearest || (d2==nearest && j<best) {best=j;nearest=d2;}
            }
        }
    }
    mate[i]=best;
    let force=body_force(i,i,a,a)+vec2f(sum)/4096.0;
    let v=a.zw+force/(3600.0*inertia(i))+acceleration(i)/3600.0;
    if !all(abs(v)<=vec2f(2048)) {atomicStore(&stats[0],3u);}
    velocity[i]=v;
}

@compute @workgroup_size(128)
fn collide(@builtin(global_invocation_id) id:vec3u){
    let i=id.x;
    if i>=N {return;}
    var p=src[i].xy;
    var v=velocity[i];
    let j=mate[i];
    if j<N && mate[j]==i {
        let d=p-src[j].xy;
        let dist=sqrt(dot(d,d));
        var normal=vec2f(select(1.0,-1.0,i<j),0);
        if dist>1e-6 {normal=d/dist;}
        let share=inertia(j)/(inertia(i)+inertia(j));
        p+=normal*(share*max(2.0*R-dist,0.0));
        let approach=dot(v-velocity[j],normal);
        if approach<0.0 {
            v-=normal*((1.0+REST)*share*approach);
            if i<j {atomicAdd(&stats[1],1u);}
        }
    }
    p+=v;
    let hi=SIZE-vec2f(R);
    v=select(v,-v,(p<vec2f(R))|(p>hi));
    dst[i]=vec4f(clamp(p,vec2f(R),hi),v);
}
