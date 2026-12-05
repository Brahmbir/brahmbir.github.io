import React, { ReactNode } from "react";

export const random = (min: number, max: number) => {
  let rand = Math.random() * (max - min);
  return rand + min;
};

let listOfColors = [
  "cyan",
  "green",
  "orange",
  "pink",
  "purple",
  "red",
  "yellow",
];

function PickRandomColor(Color = listOfColors): String {
  const random = Math.floor(Math.random() * Color.length);
  return Color[random];
}

export const uid = () =>
  String(Date.now().toString(32) + Math.random().toString(16)).replace(
    /\./g,
    "",
  );

function getHtmlFromString(str: String, spanToAll: boolean = false): ReactNode {
  let [firstSplit, ...restSpit] = str.replace("\n", "<-⛓️‍💥->").split("{{");

  const id2 = uid();

  let ResultHTML = () => (
    <React.Fragment key={"in" + id2}>
      {addBreakLine(firstSplit)}
      {restSpit.map((ele, i) => {
        let [ctext, text] = ele.split("}}");

        const id = uid();

        let code = ctext.split("=>");

        if (code.length == 1) {
          let [addtext, address] = code[0].split("🔗");
          return (
            <>
              <Rspan Link={address} key={`${id}-${i}`}>
                {addtext}
              </Rspan>
              {addBreakLine(text)}
            </>
          );
        }

        let [addtext, address] = code[1].split("🔗");

        return (
          <React.Fragment key={`con-${id}-${i}`}>
            <Rspan Link={address} key={`${id}-${i}`} Color={code[0]}>
              {addtext}
            </Rspan>
            {addBreakLine(text)}
          </React.Fragment>
        );
      })}
    </React.Fragment>
  );

  return spanToAll ? (
    <span key={"inSpan" + id2}>
      <ResultHTML key={"span" + id2} />
    </span>
  ) : (
    <ResultHTML key={id2} />
  );
}

function addBreakLine(text: string, spanToAll: boolean = false) {
  let len = text.split("<-⛓️‍💥->");

  return len.length == 1 ? (
    spanToAll ? (
      <span> {text}</span>
    ) : (
      text
    )
  ) : (
    <>
      {spanToAll ? <span> {len[0]}</span> : len[0]}
      <br />
      {spanToAll ? <span> {len[1]}</span> : len[1]}
    </>
  );
}

export default function Rspan({
  children,
  Color,
  Link,
}: {
  children: ReactNode;
  Color?: string;
  Link?: string;
}) {
  let color = Color || PickRandomColor();

  if (Link)
    return (
      <a href={Link} target="_blank" data-color={color}>
        {children}
      </a>
    );

  return <span data-color={color}>{children}</span>;
}

export { PickRandomColor, getHtmlFromString };
