import {auth,db,functions} from "../shared/firebase.js";
import {onAuthStateChanged,signInWithEmailAndPassword,signOut,getIdTokenResult} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {collection,getDocs,query,limit,orderBy,startAfter,doc,getDoc,updateDoc,serverTimestamp} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {SERVICES,serviceId} from "../shared/services.js";
import {httpsCallable} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";
const $=id=>document.getElementById(id),state={workers:[],orders:[],customers:[],tickets:[],disabledServices:[],cursors:{workers:null,orders:null,customers:null,tickets:null},hasMore:{workers:true,orders:true,customers:true,tickets:true}};
function toast(m,t){const n=document.createElement("div");n.className="toast "+(t||"");n.textContent=m;$("toasts").append(n);setTimeout(()=>n.remove(),5000);}
function busy(v){$("loading").classList.toggle("hidden",!v);}
function error(e){return e.code==="permission-denied"?"Administrator permission is missing.":String(e.code||"").startsWith("functions/")&&e.message?e.message:"Request failed. Please try again."; }
const call=(n,d)=>httpsCallable(functions,n)(d);
$("loginForm").onsubmit=async e=>{e.preventDefault();busy(true);try{await signInWithEmailAndPassword(auth,$("email").value.trim(),$("password").value);}catch(x){toast(error(x),"error");}finally{busy(false);}};
$("logout").onclick=()=>signOut(auth);
const PAGE_SIZE=100;
const collections={workers:"workers",orders:"orders",customers:"customers",tickets:"supportTickets"};
function updateCounts(){
 $("customerCount").textContent=state.customers.length;
 $("workerCount").textContent=state.workers.length;
 $("openCount").textContent=state.orders.filter(x=>!["COMPLETED","CANCELLED","EXPIRED"].includes(x.status)).length;
 $("ticketCount").textContent=state.tickets.filter(x=>x.status==="OPEN").length;
}
async function loadPage(name,reset=false){
 if(reset){state[name]=[];state.cursors[name]=null;state.hasMore[name]=true;}
 if(!state.hasMore[name])return;
 const base=collection(db,collections[name]);
 const constraints=[orderBy("createdAt","desc")];
 if(state.cursors[name])constraints.push(startAfter(state.cursors[name]));
 constraints.push(limit(PAGE_SIZE));
 const snap=await getDocs(query(base,...constraints));
 state[name].push(...snap.docs.map(d=>({id:d.id,...d.data()})));
 if(snap.docs.length)state.cursors[name]=snap.docs[snap.docs.length-1];
 state.hasMore[name]=snap.docs.length===PAGE_SIZE;
 const button=$("loadMore"+name[0].toUpperCase()+name.slice(1));
 if(button)button.classList.toggle("hidden",!state.hasMore[name]);
}
async function loadMore(name){
 busy(true);
 try{await loadPage(name);updateCounts();render();}
 catch(e){toast(error(e),"error");}
 finally{busy(false);}
}
async function loadData(){
 busy(true);
 try{
  await Promise.all(Object.keys(collections).map(name=>loadPage(name,true)));
  const settings=await getDoc(doc(db,"settings","serviceCatalogue"));
  state.disabledServices=settings.exists()?(settings.data().disabledServiceIds||[]):[];
  updateCounts();render();
 }catch(e){toast(error(e),"error");}
 finally{busy(false);}
}
function item(title,sub,actions){const d=document.createElement("article");d.className="item";const text=document.createElement("div"),b=document.createElement("strong"),s=document.createElement("small");b.textContent=title;s.textContent=sub;text.append(b,s);d.append(text);if(actions)d.append(actions);return d;}
function action(label,cls,fn){const b=document.createElement("button");b.className="button "+cls;b.textContent=label;b.onclick=fn;return b;}
function render(){renderServices();const w=$("workersList");w.innerHTML="";state.workers.forEach(x=>{const a=document.createElement("div");a.className="item-actions";if(x.status!=="APPROVED")a.append(action("Approve access","approve",()=>verify(x.id,"APPROVED")));if(x.status!=="REJECTED")a.append(action("Reject","reject",()=>verify(x.id,"REJECTED")));if(x.status!=="SUSPENDED")a.append(action("Suspend","reject",()=>verify(x.id,"SUSPENDED")));w.append(item(x.name||"Unnamed professional",(x.email||"")+" · "+(x.phone||"")+" · "+x.status,a));});if(!state.workers.length)w.textContent="No professional applications.";
const o=$("ordersList");o.innerHTML="";state.orders.sort((a,b)=>(b.createdAt?.toMillis?.()||0)-(a.createdAt?.toMillis?.()||0)).forEach(x=>o.append(item(x.service||"Service",x.status+" · "+(x.address||"")+" · customer "+x.customerId,null)));if(!state.orders.length)o.textContent="No requests.";
const c=$("customersList");c.innerHTML="";state.customers.forEach(x=>c.append(item(x.name||"Customer",x.email+" · "+x.phone,null)));if(!state.customers.length)c.textContent="No customers.";
const t=$("supportList");t.innerHTML="";state.tickets.forEach(x=>{const a=document.createElement("div");a.className="item-actions";if(x.status==="OPEN")a.append(action("Mark resolved","approve",async()=>{try{await updateDoc(doc(db,"supportTickets",x.id),{status:"RESOLVED",resolvedAt:serverTimestamp()});toast("Ticket updated.","success");loadData();}catch(e){toast(error(e),"error");}}));t.append(item(x.subject||"Support request",x.message+" · "+x.status,a));});if(!state.tickets.length)t.textContent="No support tickets.";}
async function renderServices(){const box=$("servicesList");box.innerHTML="";SERVICES.forEach(name=>{const id=serviceId(name),label=document.createElement("label"),input=document.createElement("input"),span=document.createElement("span");input.type="checkbox";input.value=id;input.checked=!state.disabledServices.includes(id);span.textContent=name;label.className="service-toggle";label.append(input,span);box.append(label);});}
async function saveServices(){const enabled=Array.from($("servicesList").querySelectorAll("input:checked")).map(x=>x.value);const disabled=SERVICES.map(serviceId).filter(id=>!enabled.includes(id));busy(true);try{const result=await call("setDisabledServices",{disabledServiceIds:disabled});state.disabledServices=disabled;toast("Catalogue updated. "+(result.data.cancelledRequestCount||0)+" pending request(s) cancelled for disabled services.","success");}catch(e){toast(error(e),"error");}finally{busy(false);}}
async function verify(workerId,status){busy(true);try{await call("setWorkerVerification",{workerId,status});toast("Professional access status updated.","success");await loadData();}catch(e){toast(error(e),"error");}finally{busy(false);}}
document.querySelectorAll("[data-tab]").forEach(b=>b.onclick=()=>{document.querySelectorAll("[data-tab]").forEach(x=>x.classList.toggle("active",x===b));["workers","orders","customers","support","services"].forEach(n=>$(n+"Tab").classList.toggle("hidden",n!==b.dataset.tab));});
$("refresh").onclick=loadData;$("saveServices").onclick=saveServices;
Object.keys(collections).forEach(name=>{const button=$("loadMore"+name[0].toUpperCase()+name.slice(1));if(button)button.onclick=()=>loadMore(name);});
onAuthStateChanged(auth,async user=>{if(!user){$("loginPanel").classList.remove("hidden");$("dashboard").classList.add("hidden");$("logout").classList.add("hidden");return;}try{const token=await getIdTokenResult(user,true);if(token.claims.admin!==true){toast("This account is not authorized as an administrator.","error");await signOut(auth);return;}$("loginPanel").classList.add("hidden");$("dashboard").classList.remove("hidden");$("logout").classList.remove("hidden");$("adminEmail").textContent=user.email||"Administrator";await loadData();}catch(e){toast(error(e),"error");await signOut(auth);}});
