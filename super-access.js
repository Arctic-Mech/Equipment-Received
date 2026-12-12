/* Who may see the superintendent's manpower board.

   Shared by the main app (which decides whether to put the tab in the nav at all) and by
   super.js (which decides whether to build the page at all), so the two can never drift apart.

   Matched on the people-record id first, then the email, then the name, so it keeps working
   whether the device signed in by name or by email.

   Note this is a UI gate, not a security boundary: it decides what gets drawn, not what the
   database will hand out. The real lock is the Firestore rules on the su* collections. */
const SUPER_IDS    = ["p-jaren-eells"];
const SUPER_EMAILS = ["jareneells@arctic.biz"];

const norm = (f,l) => (String(f||"")+" "+String(l||"")).toLowerCase()
  .replace(/[^a-z0-9 ]/g,"").replace(/\s+/g," ").trim();

export function isSuper(u){
  if(!u) return false;
  if(u.id && SUPER_IDS.includes(u.id)) return true;
  if(u.email && SUPER_EMAILS.includes(String(u.email).trim().toLowerCase())) return true;
  const n = norm(u.first, u.last);
  return !!n && SUPER_IDS.includes("p-"+n.replace(/ /g,"-"));
}

export { SUPER_IDS, SUPER_EMAILS };
