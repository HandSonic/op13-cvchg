// SPDX-License-Identifier: GPL-2.0
/* Replay actual callback and parameter operations on private memory. */
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
typedef uint8_t u8;
typedef uint16_t u16;
typedef uint32_t u32;
struct kprobe;
struct pt_regs { unsigned long regs[1]; };
struct kernel_param;
struct kernel_param_ops {
	int (*set)(const char *, const struct kernel_param *);
	int (*get)(char *, const struct kernel_param *);
};
#define module_param_cb(a,b,c,d)
#define MODULE_PARM_DESC(a,b)
#define ARRAY_SIZE(a) (sizeof(a) / sizeof((a)[0]))
#define READ_ONCE(x) (x)
#define WRITE_ONCE(x,y) ((x) = (y))
#define atomic_read(x) (*(x))
#define atomic_inc(x) (++*(x))
#define pr_info(...) do { if (0) printf(__VA_ARGS__); } while (0)
#define kaddr_valid(x) ((x) != 0)
#define puc_lock(flags) (*(flags) = 0)
#define puc_unlock(flags) ((void)(flags))
#define puc_poison(why) (puc_poisoned = 1)
#define puc_skip(reason, ...) (-(reason))
static int ladder_hook, ladder_vbat = 4570;
static int puc_calls, puc_patch, puc_poisoned, g_desc_off;
static bool ladder_force, ladder_probe, puc_kp_ok = true;
static u32 cv_rd32(unsigned long addr)
{
	u32 word;
	memcpy(&word,(const void *)addr,sizeof(word));
	return word;
}
#define atomic_add(n, x) (*(x) += (n))
#define atomic_set(x, n) (*(x) = (n))
static int puc_orig_last_vbat;
static bool curve_layout_ok = true;
#include "puc.inc"
typedef u32 step[5];
_Static_assert(sizeof(unsigned long) == 8, "64-bit slots required");
_Static_assert(sizeof(step) == PUC_ROW_SZ, "wrong stride");
struct desc { step *rows; u32 n; };
struct strategy { u8 prefix[0x448]; struct desc *desc; u32 level; };
/* Build synthetic AArch64 data flows. Neither firmware nor device data is needed. */
static int emit_index(u32 *w, unsigned off, int obj, int d, int lev, int count,
		      int stride, int rows, bool reverse)
{
	u32 xd=0xf9400000u | ((off/8)<<10);
	u32 wl=0xb9400000u | (((off+8)/4)<<10);
	int i=0;
	w[i++]=xd|d;
	w[i++]=wl|lev;
	w[i++]=0xb9400800u|(d<<5)|count;
	w[i++]=0x6b00001fu|((reverse?count:lev)<<5)|((reverse?lev:count)<<16);
	w[i++]=reverse?0x540000adu:0x540000aau;
	w[i++]=0xaa0003e0u|obj;
	w[i++]=0x94000001u;
	w[i++]=xd|(obj<<5)|d;
	w[i++]=(wl|0x00400000u)|(obj<<5)|lev;
	w[i++]=0x52800280u|stride;
	w[i++]=0xf9400000u|(d<<5)|rows;
	w[i++]=(reverse?0x9ba00000u:0x9b200000u)|(lev<<5)|(stride<<16)|(rows<<10)|16;
	return i;
}
static void check_layouts(void)
{
	u32 w[CV_PUC_WORDS];
	int offsets[]={0x2f0,0x310,0x378,0x440,0x448,0x568,0x710,0xa20};
	for (u32 t=0;t<ARRAY_SIZE(offsets);t++) {
		for (int pos=0;pos<=CV_PUC_WORDS-12;pos+=4) {
			for (int j=0;j<CV_PUC_WORDS;j++) w[j]=0xd503201fu;
			int n=emit_index(w+pos,offsets[t],19+t,2+t,11+t,8,1,10,t%2);
			assert(n==12 && curve_infer_offset((unsigned long)w)==offsets[t]);
			for (int i=0;i<n;i++) {
				u32 keep=w[pos+i];
				if (i==6) continue;
				w[pos+i]=0xd503201fu; /* missing link */
				assert(curve_infer_offset((unsigned long)w)<=0);
				w[pos+i]=keep;
			}
		}
	}
	memset(w,0,sizeof(w));
	emit_index(w,0x448,21,9,10,8,11,12,true);
	w[9]=0x5280030bu; /* wrong stride, unrelated mov #20 */
	w[15]=0x5280028cu;
	assert(!curve_infer_offset((unsigned long)w));
	emit_index(w,0x448,21,9,10,8,11,12,true);
	w[7]+=1u<<10; /* different object field */
	assert(!curve_infer_offset((unsigned long)w));
	emit_index(w,0x448,21,9,10,8,11,12,true);
	w[10]=0xf940000cu; /* not desc->rows */
	assert(!curve_infer_offset((unsigned long)w));
	emit_index(w,0x448,21,9,10,8,11,12,true);
	w[6]=0xaa0103f5u; /* clobber strategy alias */
	assert(!curve_infer_offset((unsigned long)w));
	emit_index(w,0x448,21,9,10,8,11,12,true);
	w[21]=0xaa1503e0u; /* restore x0 from x21 before a second candidate */
	emit_index(w+22,0x378,20,2,3,4,5,6,false);
	assert(curve_infer_offset((unsigned long)w)<0);
	memset(w,0,sizeof(w));
	emit_index(w,0x448,21,9,10,8,11,12,true);
	g_desc_off=curve_infer_offset((unsigned long)w);
	assert(g_desc_off==0x448);
}
static int simulate(step *rows, u32 n, u32 level)
{
	struct desc desc = {rows,n};
	struct strategy obj = {.desc=&desc,.level=level};
	struct pt_regs regs = {{(unsigned long)&obj}};
	return puc_pre(NULL, &regs);
}
static void reset_ladder(void)
{
	int done, skip;
	unsigned long addr;
	ladder_hook=0;
	puc_restore_all_locked(&done,&skip,&addr);
	assert(!skip && !puc_saved_n);
}
static void configure(const char *wire)
{
	char buf[4096];
	assert(!curve_ops.set(wire,NULL));
	int len=curve_ops.get(buf,NULL);
	assert(len>0 && len<(int)sizeof(buf));
	buf[len-1]=0;
	assert(!strcmp(buf,wire));
}

static void check_switches(void)
{
	char buf[80];
	const char *wire="2,11000,4110,5000,0,30,3350,11000,4560,2500,1,0,2100;"
			 "2,11000,4150,5000,0,30,3150,11000,4560,2500,1,0,2050";
	step a[2]={{11000,4110,5000,0,30},{11000,4560,2500,1,0}};
	step b[2]={{11000,4150,5000,0,30},{11000,4560,2500,1,0}};
	step orig[2];
	memcpy(orig,a,sizeof(a));
	for(int mode=0;mode<=2;mode++) {
		for(int order=0;order<2;order++) {
			ladder_hook=mode;
			if(order) assert(!simulate(a,2,0));
			configure(wire);
			assert(!simulate(a,2,0) && !simulate(a,2,1));
			assert(a[0][2]==3350 && a[1][2]==2100);
			assert(a[0][1]==(mode==2?4570:4110) && a[1][1]==(mode?4570:4560));
			int n=curve_stat_ops.get(buf,NULL);
			buf[n]=0;
			assert(!strcmp(buf,"2 1 2100 0 0 1\n"));
			if(!order) reset_ladder();
			configure("0");
			if(order) reset_ladder();
			assert(!memcmp(a,orig,sizeof(a)));
		}
	}
	curve_layout_ok=false;
	assert(curve_ops.set(wire,NULL)==-ENODEV);
	curve_layout_ok=true;
	configure(wire);
	assert(!simulate(a,2,0) && curve_match==0);
	assert(!simulate(b,2,0) && curve_match==1 && b[0][2]==3150);
	assert(!memcmp(a,orig,sizeof(a)));
	const char *bad[]={"","0,0","-1","33","2,","1,11000,4560,5000,1,0,5500",
		"1,11000,4560,5000,1,0,512","01,11000,4560,5000,1,0,500",
		"2,11000,4110,5000,0,30,1000,11000,4560,2500,1,0,2000",
		"1,11000,4560,5000,1,0,1000;","1,11000,4560,5000,1,0,1000\n0"};
	for(u32 i=0;i<ARRAY_SIZE(bad);i++) {
		assert(curve_ops.set(bad[i],NULL)==-EINVAL);
		assert(curve_match==1 && b[0][2]==3150);
	}
	configure("0");
	assert(b[0][2]==5000 && b[1][2]==2500);
	configure(wire);
	a[0][4]++;
	assert(!simulate(a,2,0) && curve_match<0 && a[0][2]==5000);
	a[0][4]--;
	assert(!simulate(a,2,0) && curve_match==0);
	a[1][2]=1600;
	configure("0");
	assert(a[0][2]==5000 && a[1][2]==1600 && curve_restore_skips==1);
	assert(curve_ops.set(wire,NULL)==-ENODEV);
	curve_restore_skips=0; /* new load */
	memcpy(a,orig,sizeof(a));
	configure(wire);
	assert(!simulate(a,2,0) && curve_match==0);
	assert(simulate(a,0,0)==-3 && curve_match<0);
	assert(curve_ops.set(wire,NULL)==-ENODEV);
	configure("0");
}

int main(int argc, char **argv)
{
	check_layouts();
	if (argc==2 && !strcmp(argv[1],"--layout")) {
		u32 w[CV_PUC_WORDS];
		while(scanf("%x",&w[0])==1) {
			for(int k=1;k<CV_PUC_WORDS;k++)
				if(scanf("%x",&w[k])!=1) return 2;
			printf("%d\n",curve_infer_offset((unsigned long)w));
		}
		return feof(stdin)?0:2;
	}
	if(argc==1) {
		check_switches();
		puts("PASS: layout evidence, all ladder modes, same-length tables, rollback and invalid input");
		return 0;
	}
	if(strcmp(argv[1],"--tables")) return 2;
	char wire[4096];
	unsigned id,n;
	int mode,mv;
	if(scanf("%d %d %4094s",&mode,&mv,wire)!=3) return 2;
	while(scanf("%u %u",&id,&n)==2) {
		step rows[PUC_MAXROWS], original[PUC_MAXROWS];
		if(!n||n>PUC_MAXROWS) return 2;
		for(u32 i=0;i<n;i++)
			for(int j=0;j<5;j++)
				if(scanf("%u",&rows[i][j])!=1) return 2;
		memcpy(original,rows,n*sizeof(step));
		ladder_hook=mode;
		ladder_vbat=mv;
		configure(wire);
		int rc=simulate(rows,n,0);
		for(u32 i=0;i<n;i++) {
			assert(simulate(rows,n,i)==rc);
			if(curve_match>=0) assert(curve_level==(int)i);
		}
		printf("%u %d %d",id,rc,curve_match);
		for(u32 i=0;i<n;i++) {
			assert(rows[i][0]==original[i][0] && rows[i][3]==original[i][3] && rows[i][4]==original[i][4]);
			printf(" %u/%u",rows[i][1],rows[i][2]);
		}
		putchar('\n');
		configure("0");
		reset_ladder();
		assert(!memcmp(rows,original,n*sizeof(step)));
	}
	return feof(stdin)?0:2;
}
