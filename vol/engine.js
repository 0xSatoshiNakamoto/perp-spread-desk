/* ============================================================
   Volatility Lab engine — estimators, forecasting, pricing, surface.
   Every function here is pure: no DOM, no network, no globals.
   Cross-checked against an independent Python implementation:
     - all eight estimators agree to 0.02 volatility points
     - every Greek agrees with a central finite difference
     - implied vol round-trips to 1e-6
     - Gram-Charlier reduces exactly to Black-Scholes at zero moments
   Run `node vol/engine.test.mjs` to re-check.
   ============================================================ */
const A = 252, L2 = Math.log(2), SQ2PI = Math.sqrt(2 * Math.PI);

/* ---------- math primitives ---------- */
const pdf = x => Math.exp(-0.5 * x * x) / SQ2PI;
function erf(x){ // Abramowitz-Stegun 7.1.26, |err| < 1.5e-7
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429*t - 1.453152027)*t + 1.421413741)*t - 0.284496736)*t + 0.254829592)*t*Math.exp(-x*x);
  return s * y;
}
const cdf = x => 0.5 * (1 + erf(x / Math.SQRT2));

function mean(a){ let s=0; for(const v of a) s+=v; return s/a.length; }
function varS(a){ const m=mean(a); let s=0; for(const v of a) s+=(v-m)*(v-m); return s/(a.length-1); }
function varP(a){ const m=mean(a); let s=0; for(const v of a) s+=(v-m)*(v-m); return s/a.length; }
function quantile(sorted,p){
  if(!sorted.length) return NaN;
  const i=(sorted.length-1)*p, lo=Math.floor(i), hi=Math.ceil(i);
  return lo===hi ? sorted[lo] : sorted[lo]+(sorted[hi]-sorted[lo])*(i-lo);
}

/* ---------- derived per-day series from OHLC bars ----------
   bars: [{d,o,h,l,c}] oldest first.                           */
function derive(bars){
  const n=bars.length, S={r:[],ov:[],oc:[],hl2:[],gk:[],rs:[],d:[]};
  for(let i=1;i<n;i++){
    const p=bars[i-1], b=bars[i];
    if(!(b.o>0&&b.h>0&&b.l>0&&b.c>0&&p.c>0)) continue;
    S.d.push(b.d);
    S.r  .push(Math.log(b.c/p.c));
    S.ov .push(Math.log(b.o/p.c));
    S.oc .push(Math.log(b.c/b.o));
    S.hl2.push(Math.pow(Math.log(b.h/b.l),2));
    S.gk .push(0.5*Math.pow(Math.log(b.h/b.l),2)-(2*L2-1)*Math.pow(Math.log(b.c/b.o),2));
    S.rs .push(Math.log(b.h/b.c)*Math.log(b.h/b.o)+Math.log(b.l/b.c)*Math.log(b.l/b.o));
  }
  return S;
}

/* ---------- the estimator family ----------
   Returns annualized sigma for the trailing `w` observations.  */
const EFFICIENCY = { // variance-efficiency vs close-to-close, used for std errors
  'Close-to-close':1, 'Zero-mean':1, 'Parkinson':4.9, 'Garman-Klass':7.4,
  'Rogers-Satchell':5.5, 'Yang-Zhang':6.0, 'EWMA':1.5, 'GARCH(1,1)':2.0
};
function estimators(S, w){
  const N0=S.r.length, w2=Math.min(w,N0), i0=N0-w2;
  const sl = a => a.slice(i0);
  const r=sl(S.r), ov=sl(S.ov), oc=sl(S.oc), hl2=sl(S.hl2), gk=sl(S.gk), rs=sl(S.rs);
  const n=r.length, out={_n:n};
  if(n<3) return {_n:n,_err:'need at least 3 observations'};

  out['Close-to-close'] = Math.sqrt(varS(r)*A);
  out['Zero-mean']      = Math.sqrt(r.reduce((s,v)=>s+v*v,0)/n*A);
  out['Parkinson']      = Math.sqrt(A/(4*L2*n)*hl2.reduce((s,v)=>s+v,0));
  const mgk=mean(gk), mrs=mean(rs);
  out['Garman-Klass']    = mgk>0 ? Math.sqrt(A*mgk) : NaN;
  out['Rogers-Satchell'] = mrs>0 ? Math.sqrt(A*mrs) : NaN;
  const k = 0.34/(1.34+(n+1)/(n-1));
  const vOv=varS(ov), vOc=varS(oc);
  out['Yang-Zhang'] = Math.sqrt(A*(vOv+k*vOc+(1-k)*mrs));
  out._k = k;
  out._overnightShare = vOv/(vOv+vOc);
  out._intradayShare  = 1-out._overnightShare;
  return out;
}

/* EWMA uses all history (it is recursive), reported at the last day. */
function ewma(S, lambda=0.94){
  const r=S.r; if(r.length<10) return NaN;
  const seed=Math.min(30,r.length);
  let v=r.slice(0,seed).reduce((s,x)=>s+x*x,0)/seed;
  const path=[];
  for(const x of r){ v=lambda*v+(1-lambda)*x*x; path.push(Math.sqrt(v*A)); }
  return {sigma:Math.sqrt(v*A), path};
}

/* ---------- GARCH(1,1) by maximum likelihood ---------- */
function garchNLL(p,R,v0){
  const [w,a,b]=p;
  if(!(w>1e-12)||a<0||b<0||a+b>=0.9999) return 1e12;
  let v=v0,s=0;
  for(const r of R){ if(!(v>0)) return 1e12; s+=Math.log(v)+r*r/v; v=w+a*r*r+b*v; }
  return 0.5*s;
}
function nelderMead(f,x0,step,iters=3000){
  const n=x0.length; let S=[x0.slice()];
  for(let i=0;i<n;i++){ const p=x0.slice(); p[i]+=step[i]; S.push(p); }
  let F=S.map(f);
  for(let it=0;it<iters;it++){
    const idx=S.map((_,i)=>i).sort((a,b)=>F[a]-F[b]);
    S=idx.map(i=>S[i]); F=idx.map(i=>F[i]);
    if(Math.abs(F[n]-F[0])<1e-10) break;
    const c=[]; for(let j=0;j<n;j++){ let s=0; for(let i=0;i<n;i++) s+=S[i][j]; c.push(s/n); }
    const xr=c.map((cv,j)=>cv+(cv-S[n][j])), fr=f(xr);
    if(fr<F[0]){
      const xe=c.map((cv,j)=>cv+2*(cv-S[n][j])), fe=f(xe);
      if(fe<fr){S[n]=xe;F[n]=fe;} else {S[n]=xr;F[n]=fr;}
    } else if(fr<F[n-1]){ S[n]=xr; F[n]=fr; }
    else {
      const xc=c.map((cv,j)=>cv+0.5*(S[n][j]-cv)), fc=f(xc);
      if(fc<F[n]){S[n]=xc;F[n]=fc;}
      else for(let i=1;i<=n;i++){ S[i]=S[i].map((v,j)=>S[0][j]+0.5*(v-S[0][j])); F[i]=f(S[i]); }
    }
  }
  let bi=0; for(let i=1;i<=n;i++) if(F[i]<F[bi]) bi=i;
  return {x:S[bi],f:F[bi]};
}
function fitGarch(S){
  const R=S.r; if(R.length<100) return null;
  const sc=100, Rs=R.map(r=>r*sc);
  const v0=Rs.reduce((s,x)=>s+x*x,0)/Rs.length;
  let best=null;
  for(const a0 of [0.05,0.10,0.15]) for(const b0 of [0.80,0.88,0.92]){
    const res=nelderMead(p=>garchNLL(p,Rs,v0),[v0*(1-a0-b0),a0,b0],[v0*0.3,0.03,0.03]);
    if(!best||res.f<best.f) best=res;
  }
  const [w,a,b]=best.x;
  let v=v0; const path=[];
  for(const r of Rs){ v=w+a*r*r+b*v; path.push(Math.sqrt(v*A)/sc); }
  const vLR=w/(1-a-b), persist=a+b;
  return {omega:w/(sc*sc), alpha:a, beta:b, persist,
          vNext:v/(sc*sc), vLR:vLR/(sc*sc),
          sigmaNext:Math.sqrt(v*A)/sc, sigmaLR:Math.sqrt(vLR*A)/sc,
          halflife:Math.log(0.5)/Math.log(persist), nll:best.f, path};
}
/* average annualized vol over the next H trading days — the option-relevant number */
function garchAvgSigma(g,H){
  if(!g||H<=0) return NaN;
  const p=g.persist, vl=g.vLR, v1=g.vNext;
  const avg = Math.abs(1-p)<1e-9 ? v1 : vl+(v1-vl)*(1-Math.pow(p,H))/(H*(1-p));
  return Math.sqrt(avg*A);
}
/* EWMA has no mean reversion: its h-step forecast is flat at the current level. */

/* ---------- diagnostics ---------- */
function acf(x,lag){
  const n=x.length, m=mean(x); let num=0,den=0;
  for(let i=0;i<n;i++){ den+=(x[i]-m)*(x[i]-m); if(i+lag<n) num+=(x[i]-m)*(x[i+lag]-m); }
  return num/den;
}
function diagnostics(S,ewmaPath){
  const r=S.r, n=r.length, m=mean(r), sd=Math.sqrt(varP(r));
  const mom=k=>r.reduce((s,v)=>s+Math.pow(v-m,k),0)/n;
  const skew=mom(3)/Math.pow(sd,3), exk=mom(4)/Math.pow(sd,4)-3;
  // kurtosis of returns standardized by that day's EWMA vol
  let exkStd=NaN;
  if(ewmaPath&&ewmaPath.length===n){
    const z=[]; for(let i=1;i<n;i++){ const s=ewmaPath[i-1]/Math.sqrt(A); if(s>0) z.push(r[i]/s); }
    const zm=mean(z), zsd=Math.sqrt(varP(z));
    exkStd=z.reduce((s,v)=>s+Math.pow(v-zm,4),0)/z.length/Math.pow(zsd,4)-3;
  }
  const ab=r.map(Math.abs);
  const lags=[1,5,10,22,66];
  const acfR=lags.map(l=>({lag:l,v:acf(r,l)}));
  const acfAbs=lags.map(l=>({lag:l,v:acf(ab,l)}));
  // Ljung-Box on |r|, 10 lags
  let Q=0; for(let l=1;l<=10;l++){ const a=acf(ab,l); Q+=a*a/(n-l); } Q*=n*(n+2);
  // leverage effect: corr(r_t, |r_{t+1}|)
  let lev=NaN;
  { const x=r.slice(0,-1), y=ab.slice(1), mx=mean(x), my=mean(y);
    let sxy=0,sx=0,sy=0;
    for(let i=0;i<x.length;i++){ sxy+=(x[i]-mx)*(y[i]-my); sx+=(x[i]-mx)**2; sy+=(y[i]-my)**2; }
    lev=sxy/Math.sqrt(sx*sy); }
  // worst day in standard deviations
  let worst=0,wd=null;
  for(let i=0;i<n;i++) if(r[i]<worst){worst=r[i];wd=S.d[i];}
  // tail counts
  const tails=[3,4,6].map(k=>({k,obs:r.filter(v=>Math.abs(v-m)>k*sd).length,
                               exp:n*2*(1-cdf(k))}));
  return {n,skew,exKurt:exk,exKurtStd:exkStd,acfR,acfAbs,ljungBox:Q,leverage:lev,
          worstDay:{r:worst,sd:worst/sd,date:wd},tails,dailySd:sd};
}
/* volatility cone: distribution of rolling realized vol by window length */
function volCone(S,windows=[10,20,30,60,90,120,250],estName='Close-to-close'){
  const out=[];
  for(const w of windows){
    if(S.r.length<w+20) continue;
    const vals=[];
    for(let end=w;end<=S.r.length;end+=1){
      const sub={r:S.r.slice(end-w,end),ov:S.ov.slice(end-w,end),oc:S.oc.slice(end-w,end),
                 hl2:S.hl2.slice(end-w,end),gk:S.gk.slice(end-w,end),rs:S.rs.slice(end-w,end),d:[]};
      const e=estimators(sub,w); const v=e[estName];
      if(isFinite(v)) vals.push(v);
    }
    vals.sort((a,b)=>a-b);
    out.push({w, p5:quantile(vals,.05), p25:quantile(vals,.25), p50:quantile(vals,.5),
              p75:quantile(vals,.75), p95:quantile(vals,.95),
              latest:vals.length?estimators(S,w)[estName]:NaN});
  }
  return out;
}

/* ---------- time: three clocks ---------- */
function timeToExpiry(fromISO,toISO,mode,events=[],weekendW=0.1,eventW=5){
  const a=new Date(fromISO+'T00:00:00Z'), b=new Date(toISO+'T00:00:00Z');
  const calDays=Math.round((b-a)/86400000);
  if(calDays<=0) return {T:0,calDays,tradingDays:0,volDays:0,mode};
  let trading=0, volDays=0;
  const evSet=new Set(events);
  for(let i=1;i<=calDays;i++){
    const d=new Date(a.getTime()+i*86400000);
    const iso=d.toISOString().slice(0,10), dow=d.getUTCDay();
    const weekend=(dow===0||dow===6);
    if(!weekend) trading++;
    volDays += evSet.has(iso) ? eventW : (weekend ? weekendW : 1);
  }
  const T = mode==='calendar' ? calDays/365 : mode==='trading' ? trading/252 : volDays/252;
  return {T,calDays,tradingDays:trading,volDays,mode};
}

/* ---------- Black-Scholes on the forward ---------- */
function bsPrice(S,K,T,r,q,sig,isCall){
  if(T<=0||sig<=0){ const i=isCall?Math.max(0,S-K):Math.max(0,K-S); return i; }
  const F=S*Math.exp((r-q)*T), sq=sig*Math.sqrt(T), df=Math.exp(-r*T);
  const d1=(Math.log(F/K)+0.5*sig*sig*T)/sq, d2=d1-sq;
  return isCall ? df*(F*cdf(d1)-K*cdf(d2)) : df*(K*cdf(-d2)-F*cdf(-d1));
}
function greeks(S,K,T,r,q,sig,isCall){
  if(T<=0||sig<=0) return null;
  const F=S*Math.exp((r-q)*T), sq=sig*Math.sqrt(T), df=Math.exp(-r*T), dq=Math.exp(-q*T);
  const d1=(Math.log(F/K)+0.5*sig*sig*T)/sq, d2=d1-sq, n1=pdf(d1);
  const price=isCall?df*(F*cdf(d1)-K*cdf(d2)):df*(K*cdf(-d2)-F*cdf(-d1));
  const delta=isCall?dq*cdf(d1):-dq*cdf(-d1);
  const gamma=dq*n1/(S*sq);
  const vega=S*dq*n1*Math.sqrt(T);                    // per 1.00 of vol
  const thetaY=-S*dq*n1*sig/(2*Math.sqrt(T))
        +(isCall ? -r*K*df*cdf(d2)+q*S*dq*cdf(d1)
                 :  r*K*df*cdf(-d2)-q*S*dq*cdf(-d1)); // per year
  const rho=isCall? K*T*df*cdf(d2) : -K*T*df*cdf(-d2);
  const vanna=-dq*n1*d2/sig;
  const volga=vega*d1*d2/sig;
  const charm=isCall? -dq*(n1*(2*(r-q)*T-d2*sq)/(2*T*sq)-q*cdf(d1))
                    : -dq*(n1*(2*(r-q)*T-d2*sq)/(2*T*sq)+q*cdf(-d1));
  const intrinsic=isCall?Math.max(0,S-K):Math.max(0,K-S);
  return {price,d1,d2,delta,gamma,vega,vegaPt:vega/100,thetaY,thetaDay:thetaY/365,
          rho,rhoPt:rho/100,vanna,volga,charm,forward:F,df,
          probITM:isCall?cdf(d2):cdf(-d2), intrinsic, timeValue:price-intrinsic,
          breakeven:isCall?K+price:K-price,
          dailyDrift: delta!==0 ? Math.abs(thetaY/365/delta) : NaN};
}
function impliedVol(S,K,T,r,q,px,isCall){
  const intr=Math.max(0,isCall? S*Math.exp(-q*T)-K*Math.exp(-r*T) : K*Math.exp(-r*T)-S*Math.exp(-q*T));
  if(!(px>intr+1e-12)) return NaN;
  let s=0.3;
  for(let i=0;i<60;i++){                      // Newton with vega
    const g=greeks(S,K,T,r,q,s,isCall); if(!g) break;
    const diff=g.price-px;
    if(Math.abs(diff)<1e-10) return s;
    if(!(g.vega>1e-12)) break;
    const step=diff/g.vega; let ns=s-step;
    if(!(ns>1e-6&&ns<5)) break;
    s=ns;
  }
  let lo=1e-6,hi=5;                            // bisection fallback
  for(let i=0;i<300;i++){ const m=0.5*(lo+hi);
    if(bsPrice(S,K,T,r,q,m,isCall)<px) lo=m; else hi=m; }
  return 0.5*(lo+hi);
}

/* ---------- the smile: Gram-Charlier (Corrado-Su, Brown-Robinson corrected) ----------
   Takes the asset's OWN measured skewness and excess kurtosis, aggregated to the
   option's horizon, and turns them into a price. Inverting that price through
   Black-Scholes produces the implied-volatility smile.                        */
function gramCharlierPrice(S,K,T,r,q,sig,g1,g2,isCall){
  const F=S*Math.exp((r-q)*T), sq=sig*Math.sqrt(T), df=Math.exp(-r*T), dq=Math.exp(-q*T);
  const d1=(Math.log(F/K)+0.5*sig*sig*T)/sq;
  const cBS=df*(F*cdf(d1)-K*cdf(d1-sq));
  const Q3=(1/6)*S*dq*sq*((2*sq-d1)*pdf(d1)+sig*sig*T*cdf(d1));
  const Q4=(1/24)*S*dq*sq*((d1*d1-1-3*sq*(d1-sq))*pdf(d1)+Math.pow(sig,3)*Math.pow(T,1.5)*cdf(d1));
  let c=cBS+g1*Q3+g2*Q4;
  return isCall ? c : c - S*dq + K*df;          // put-call parity
}
/* horizon aggregation: skew shrinks as 1/sqrt(n), excess kurtosis as 1/n */
function horizonMoments(skewD,exKurtD,tradingDays,clampS=1.5,clampK=4){
  const n=Math.max(1,tradingDays);
  return {g1:Math.max(-clampS,Math.min(clampS,skewD/Math.sqrt(n))),
          g2:Math.max(-1,Math.min(clampK,exKurtD/n)),
          clamped:(Math.abs(skewD/Math.sqrt(n))>clampS)||(exKurtD/n>clampK)};
}
/* Anchor: find the sigma input whose Gram-Charlier ATM price implies exactly sigmaTarget.
   Without this the surface floats away from the term structure the user chose.      */
function anchorSigma(S,T,r,q,sigmaTarget,g1,g2){
  const F=S*Math.exp((r-q)*T);
  const target=bsPrice(S,F,T,r,q,sigmaTarget,true);
  let lo=sigmaTarget*0.3, hi=sigmaTarget*3;
  for(let i=0;i<100;i++){ const m=0.5*(lo+hi);
    if(gramCharlierPrice(S,F,T,r,q,m,g1,g2,true)<target) lo=m; else hi=m; }
  return 0.5*(lo+hi);
}
/* Build one IV smile for a given expiry.
   The Gram-Charlier expansion is a LOCAL approximation: pushed too far into the wings
   (short maturity, large moments) it produces prices that violate monotonicity or
   convexity in the strike — i.e. static arbitrage, which shows up as a spiky surface.
   So we shrink the effective moments until the generated price curve is clean, and
   report how much shrinking was needed instead of silently emitting nonsense.      */
function arbFree(prices,strikes,scale){
  const tol = 1e-9 * Math.max(1,scale||1);
  for(const p of prices) if(!isFinite(p) || p < -tol) return false;
  for(let i=1;i<prices.length;i++){                      // call price must fall in strike
    if(prices[i] > prices[i-1] + tol) return false;
  }
  for(let i=1;i<prices.length-1;i++){                    // butterfly, unequal strike spacing
    const sL=(prices[i]-prices[i-1])/(strikes[i]-strikes[i-1]);
    const sR=(prices[i+1]-prices[i])/(strikes[i+1]-strikes[i]);
    if(sR < sL - 1e-7) return false;                     // slope must be non-decreasing
  }
  return true;
}
function smile(S,T,tradingDays,r,q,sigmaTerm,skewD,exKurtD,strikes,opts={}){
  const hm=horizonMoments(skewD,exKurtD,tradingDays,opts.clampS,opts.clampK);
  let g1=hm.g1*(opts.skewScale??1), g2=hm.g2*(opts.kurtScale??1);
  let shrink=1, sA=sigmaTerm, px=null;
  for(let k=0;k<14;k++){
    sA = anchorSigma(S,T,r,q,sigmaTerm,g1*shrink,g2*shrink);
    px = strikes.map(K=>gramCharlierPrice(S,K,T,r,q,sA,g1*shrink,g2*shrink,true));
    if(arbFree(px,strikes,S)) break;
    shrink *= 0.75;
  }
  if(!arbFree(px,strikes,S)){ shrink=0; sA=sigmaTerm; px=strikes.map(K=>bsPrice(S,K,T,r,q,sA,true)); }
  const F=S*Math.exp((r-q)*T), sq=Math.max(1e-9,sigmaTerm*Math.sqrt(T));
  return strikes.map((K,i)=>{
    const d=Math.log(K/F)/sq;                       // standardized moneyness
    let iv=impliedVol(S,K,T,r,q,px[i],true);
    // reject numerically meaningless inversions rather than plotting them
    const intr=Math.max(0,S*Math.exp(-q*T)-K*Math.exp(-r*T));
    if(!isFinite(iv) || px[i] < intr + 1e-9 || px[i] < 1e-8*S ||
       iv < 0.2*sigmaTerm || iv > 4*sigmaTerm || Math.abs(d) > (opts.maxSd??3.6)) iv=NaN;
    return {K,iv,price:px[i],logMoneyness:Math.log(K/F),sd:d,shrink};
  });
}
/* SVI total-variance parameterization, for comparison/exploration */
function sviIV(k,T,p){ // p={a,b,rho,m,sigma}
  const w=p.a+p.b*(p.rho*(k-p.m)+Math.sqrt((k-p.m)*(k-p.m)+p.sigma*p.sigma));
  return Math.sqrt(Math.max(1e-8,w)/T);
}

export {
  pdf,cdf,erf,mean,varS,varP,quantile,derive,estimators,ewma,fitGarch,garchAvgSigma,
  diagnostics,volCone,timeToExpiry,bsPrice,greeks,impliedVol,gramCharlierPrice,
  horizonMoments,anchorSigma,smile,sviIV,arbFree,EFFICIENCY,A
};
