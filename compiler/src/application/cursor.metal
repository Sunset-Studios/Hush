uint link=first[k],j=link?link-1:i;
visits+=uint(link!=0);
first[k]=link?links[j]:0;
active|=first[k];
float2 d=a.xy-src[j].xy;
float d2=dot(d,d);
if(j!=i && (d2<nearest || (d2==nearest && j<best))){
    best=j;
    nearest=d2;
}
